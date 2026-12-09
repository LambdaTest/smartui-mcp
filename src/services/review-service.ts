import { REVIEW } from '../constants/index.js';
import type { Area, Screenshot } from '../domain/types.js';
import { stopIfCancelled } from '../mcp/cancellation.js';
import { AppError, ErrorCode, InvalidInputError, NotFoundError } from '../errors.js';
import { planAIGroups, type AIPlanShot } from '../review/ai-planning.js';
import type { HistoryRead, ReviewFile, ReviewGroup } from '../review/model.js';
import { planGroups, type ScreenshotPlanInput } from '../review/planning.js';
import { scopeTag, WHOLE_BUILD, type ReviewScopeKey, type ReviewStore } from '../review/review-store.js';
import { checkFinding, summarize, toFinding, type BuildChange, type FindingInput, type ReviewSummary } from '../review/verdicts.js';
import type { SmartUIApi } from '../smartui/smartui-api.js';
import { screenshotIdsOf, type LocalFilesService } from './local-files.js';
import type { AISummaryView } from './actions-service.js';
import type { EvidenceService } from './evidence-service.js';

export interface ReviewScope {
  projectId: string;
  buildId: string;
  screenshotName?: string | undefined;
  variant?: string | undefined;
}

export interface ReviewProgress {
  file: ReviewFile;
  next: ReviewGroup | null;
  created: boolean;
  // What was read of the build's AI summary when this review was planned; null on a resumed review.
  ai: AISummaryView | null;
  // Set on a resumed review whose build is no longer what it was planned from.
  changed: BuildChange | null;
  // How many findings a restart threw away with the review it replaced.
  discardedFindings: number;
}

export interface ReviewServiceDeps {
  api: SmartUIApi;
  evidence: EvidenceService;
  store: ReviewStore;
  // Removes a reset review's crops with it; left out in tests that do not touch files.
  files?: Pick<LocalFilesService, 'removeCrops'>;
  now?: () => Date;
  maxGroups?: number;
  maxScreenshots?: number;
  // The build's stored AI summary, if any. Left out, the review always groups the changes itself.
  aiSummary?: (projectId: string, buildId: string) => Promise<AISummaryView>;
}

const NEEDS_REVIEW = new Set(['changes_found', 'under_review', 'new']);

export class ReviewService {
  private readonly now: () => Date;
  private readonly maxGroups: number;
  private readonly maxScreenshots: number;

  constructor(private readonly deps: ReviewServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.maxGroups = deps.maxGroups ?? REVIEW.MAX_GROUPS;
    this.maxScreenshots = deps.maxScreenshots ?? REVIEW.MAX_SCREENSHOTS;
  }

  async next(scope: ReviewScope, restart = false): Promise<ReviewProgress> {
    await this.migrate(scope.projectId, scope.buildId);
    const progress = await this.nextLocked(scope, restart);
    // Asked outside the lock: it is a request to SmartUI, and other calls on this review must not wait for it.
    return progress.created ? progress : { ...progress, changed: await this.changedSince(progress.file) };
  }

  private async nextLocked(scope: ReviewScope, restart: boolean): Promise<ReviewProgress> {
    const key = keyOf(scope);
    return this.deps.store.withLock(
      scope.projectId,
      scope.buildId,
      async () => {
        // A restart replaces the file whatever state it is in; otherwise one that cannot be read is reported.
        let found = await (restart ? this.deps.store.load(scope.projectId, scope.buildId, key).catch(() => null) : this.deps.store.load(scope.projectId, scope.buildId, key));
        // Only a client of the earlier release, writing at this moment, could put a review of one page here.
        if (found && !sameScope(found.scope, key)) throw new AppError(ErrorCode.Upstream, 'Another client is updating the reviews of this build.', { retryable: true });
        if (found && !restart) return { file: found, next: found.groups.find((g) => !g.finding) ?? null, created: false, ai: null, changed: null, discardedFindings: 0 };
        const replaced = found;
        const { file, ai } = await this.plan(scope);
        await this.deps.store.save(file);
        const discardedFindings = replaced?.groups.filter((g) => g.finding).length ?? 0;
        return { file, next: file.groups.find((g) => !g.finding) ?? null, created: true, ai, changed: null, discardedFindings };
      },
      key,
    );
  }

  async recordEvidence(projectId: string, buildId: string, screenshotId: string, areaIds: readonly string[]): Promise<void> {
    if (areaIds.length === 0) return;
    await this.migrate(projectId, buildId);
    await this.inEveryReview(projectId, buildId, (file) => {
      const seen = new Set([...(file.evidence[screenshotId] ?? []), ...areaIds]);
      file.evidence[screenshotId] = [...seen];
    });
  }

  // What a history read without element ids found for a screenshot of a build under review, which a dynamic verdict
  // is checked against. Of two reads of one element the one over more builds is kept: a later read over fewer
  // builds must not undo what a longer one showed.
  async recordHistory(projectId: string, buildId: string, screenshotId: string, read: HistoryRead): Promise<void> {
    await this.migrate(projectId, buildId);
    await this.inEveryReview(projectId, buildId, (file) => {
      const elements = { ...file.history[screenshotId]?.elements };
      for (const [id, element] of Object.entries(read.elements)) {
        if (!elements[id] || element.compared >= elements[id].compared) elements[id] = element;
      }
      file.history[screenshotId] = { complete: read.complete, pageData: read.pageData, elements };
    });
  }

  // A read is noted in every review of the build, the whole-build one and those of single pages: each checks its own
  // verdicts against what was read. A review file that cannot be read is the review tools' to report; reading
  // evidence or history must not fail over it.
  private async inEveryReview(projectId: string, buildId: string, note: (file: ReviewFile) => void): Promise<void> {
    const reviews = await this.listed(projectId, buildId);
    for (const { scope } of reviews) {
      await this.deps.store.withLock(
        projectId,
        buildId,
        async () => {
          const file = await this.deps.store.load(projectId, buildId, scope).catch(() => null);
          if (!file || !sameScope(file.scope, scope)) return;
          note(file);
          file.updatedAt = this.now().toISOString();
          await this.deps.store.save(file);
        },
        scope,
      );
    }
  }

  // A group id names its review as well as its group, so a verdict cannot land on a group of another review of the
  // same build that happens to have the same number.
  async submit(projectId: string, buildId: string, groupId: string, input: FindingInput): Promise<ReviewProgress> {
    await this.migrate(projectId, buildId);
    const key = await this.reviewOf(projectId, buildId, groupId);
    return this.deps.store.withLock(
      projectId,
      buildId,
      async () => {
        const file = await this.requireFile(projectId, buildId, key);
        const group = file.groups.find((g) => g.id === groupId);
        if (!group) throw new NotFoundError(`Group ${groupId} is not in the review of ${describeScope(key)}.`, 'Use a group_id that smartui_get_review_next returned for this build.');
        checkFinding(file, group, input);
        group.finding = toFinding(input, this.now());
        file.updatedAt = this.now().toISOString();
        await this.deps.store.save(file);
        return { file, next: file.groups.find((g) => !g.finding) ?? null, created: false, ai: null, changed: null, discardedFindings: 0 };
      },
      key,
    );
  }

  // Which review of the build a group id belongs to: a plain id is the whole build's, a suffixed one names a review of
  // one page. It is resolved before the lock is taken, so the lock is that review's own.
  private async reviewOf(projectId: string, buildId: string, groupId: string): Promise<ReviewScopeKey> {
    const reviews = await this.listed(projectId, buildId);
    const tag = groupId.split('-')[1] ?? '';
    const owner = reviews.find((file) => groupTag(file.scope) === tag);
    if (owner) return owner.scope;
    if (reviews.length === 0) throw new NotFoundError(`No review has been started for build ${buildId}.`, 'Start one with smartui_get_review_next.');
    const pages = reviews.filter((file) => !sameScope(file.scope, WHOLE_BUILD)).map((file) => describeScope(file.scope));
    throw new NotFoundError(
      `Group ${groupId} is in no review of build ${buildId}.`,
      `A group of a review of one page has an id that ends in -<12 characters>, and a group of the whole-build review has none. Call smartui_get_review_next${pages.length > 0 ? ` with the screenshot_name and variant of the review (this build has a review of ${pages.join(', and one of ')})` : ''} to get the group ids as they are now.`,
    );
  }

  async finish(projectId: string, buildId: string, scope: ScopeLike = {}): Promise<{ file: ReviewFile; summary: ReviewSummary; changed: BuildChange | null }> {
    await this.migrate(projectId, buildId);
    const file = await this.requireFile(projectId, buildId, keyOf(scope));
    const changed = await this.changedSince(file);
    return { file, summary: summarize(file, changed), changed };
  }

  // A review is a plan made from the build at one moment. A screenshot uploaded or compared again since then is not
  // what its groups describe, even when it now matches its baseline and is approved: a verdict on the old image
  // would be carried out on the new one. A screenshot that became open since is in no group. So a result from the
  // old plan would cover a build that no longer exists. Approving or rejecting leaves a row's revision alone, and a
  // move to the baseline, which does change it, has a status of its own: neither is a change to the plan.
  private async changedSince(file: ReviewFile): Promise<BuildChange | null> {
    const planned = file.planned;
    if (!planned) return null;
    const { screenshots } = await this.deps.api.getBuildScreenshots(file.projectId, file.buildId, undefined, { fresh: true });
    const current = new Map(screenshots.map((s) => [s.id, s]));
    const scope = { screenshotName: file.scope.screenshotName ?? undefined, variant: file.scope.variant ?? undefined };
    const changedScreenshotIds = Object.keys(planned).filter((id) => {
      const now = current.get(id);
      return !now || (now.revision !== planned[id] && now.status !== 'moved');
    });
    const newOpenScreenshotIds = screenshots.filter((s) => NEEDS_REVIEW.has(s.status) && matchesScope(s, scope) && !(s.id in planned)).map((s) => s.id);
    return changedScreenshotIds.length + newOpenScreenshotIds.length > 0 ? { changedScreenshotIds, newOpenScreenshotIds } : null;
  }

  // The saved review of a build or of one part of it, if there is one; nothing is changed.
  async saved(projectId: string, buildId: string, scope: ScopeLike = {}): Promise<ReviewFile | null> {
    await this.migrate(projectId, buildId);
    const key = keyOf(scope);
    const file = await this.deps.store.load(projectId, buildId, key).catch(() => null);
    return file && sameScope(file.scope, key) ? file : null;
  }

  // Every saved review of a build: the one of the whole build and those of single pages.
  async savedAll(projectId: string, buildId: string): Promise<ReviewFile[]> {
    await this.migrate(projectId, buildId);
    return this.listed(projectId, buildId);
  }

  private listed(projectId: string, buildId: string): Promise<ReviewFile[]> {
    return this.deps.store.all(projectId, buildId).catch(() => [] as ReviewFile[]);
  }

  // An earlier release kept one review per build under the build's own file name, whatever its scope. A review of one
  // page found there is moved to its own file, with group ids that name it, before anything else reads or writes the
  // reviews of the build: otherwise a request for the whole build would resume or overwrite it, and its plain ids
  // would be taken for the whole-build review's. It is checked on every call, at the cost of one file read, since a
  // client of the earlier release can still be writing. Done under both locks, the build's first, as every other path
  // takes one lock at a time. Should a review of the same page already exist, the one with more findings is kept.
  private async migrate(projectId: string, buildId: string): Promise<void> {
    const plain = await this.deps.store.load(projectId, buildId, WHOLE_BUILD).catch(() => null);
    if (plain && !sameScope(plain.scope, WHOLE_BUILD)) {
      await this.deps.store.withLock(projectId, buildId, async () => {
        const legacy = await this.deps.store.load(projectId, buildId, WHOLE_BUILD).catch(() => null);
        if (!legacy || sameScope(legacy.scope, WHOLE_BUILD)) return;
        await this.deps.store.withLock(
          projectId,
          buildId,
          async () => {
            const current = await this.deps.store.load(projectId, buildId, legacy.scope).catch(() => null);
            const findings = (file: ReviewFile | null) => file?.groups.filter((g) => g.finding).length ?? 0;
            if (!current || findings(legacy) > findings(current)) {
              const tag = groupTag(legacy.scope);
              await this.deps.store.save({ ...legacy, groups: legacy.groups.map((group) => ({ ...group, id: `${group.id.split('-')[0]}-${tag}` })) });
            }
            await this.deps.store.remove(projectId, buildId, WHOLE_BUILD);
          },
          legacy.scope,
        );
      });
    }
  }

  // Removes every review of the build, readable or not.
  async reset(projectId: string, buildId: string): Promise<boolean> {
    await this.migrate(projectId, buildId);
    const reviews = await this.listed(projectId, buildId);
    let removed = false;
    for (const scope of [WHOLE_BUILD, ...reviews.map((file) => file.scope)]) {
      removed = (await this.deps.store.withLock(projectId, buildId, () => this.deps.store.remove(projectId, buildId, scope), scope)) || removed;
    }
    for (const file of reviews) await this.deps.files?.removeCrops(screenshotIdsOf(file));
    return removed;
  }

  private async requireFile(projectId: string, buildId: string, key: ReviewScopeKey): Promise<ReviewFile> {
    const file = await this.deps.store.load(projectId, buildId, key);
    if (file && sameScope(file.scope, key)) return file;
    const all = await this.listed(projectId, buildId);
    // With no scope given and one review of the build, that review is the one meant.
    if (sameScope(key, WHOLE_BUILD) && all.length === 1) return all[0]!;
    const others = all.map((other) => describeScope(other.scope)).sort();
    throw new NotFoundError(
      `No review has been started for ${describeScope(key)} of build ${buildId}.`,
      others.length > 0
        ? `This build has a review of ${others.join(', and one of ')}. Pass the screenshot_name and variant that were given to smartui_get_review_next, or leave both out for the whole build.`
        : 'Start one with smartui_get_review_next.',
    );
  }

  private async plan(scope: ReviewScope): Promise<{ file: ReviewFile; ai: AISummaryView | null }> {
    const [{ build, screenshots }, full] = await Promise.all([
      this.deps.api.getBuildScreenshots(scope.projectId, scope.buildId, undefined, { fresh: true }),
      this.deps.api.getBuild(scope.projectId, scope.buildId),
    ]);
    // A running build has not finished comparing, so a plan made now freezes a partial set and could pass while more
    // screenshots are still arriving. (The screenshots endpoint does not carry build status, so the build is read.)
    if (full?.status === 'running') {
      throw new InvalidInputError(`Build ${full.name || build.name || scope.buildId} is still running, so its screenshots are not all compared yet.`, 'Wait until smartui_get_build shows it finished, then review.');
    }
    // A scope that matches no screenshot at all is a mistake (often a typo), not an empty but passing review.
    const scoped = scope.screenshotName !== undefined || scope.variant !== undefined;
    if (scoped && !screenshots.some((s) => matchesScope(s, scope))) {
      throw new NotFoundError(`No screenshot in build ${scope.buildId} matches ${describeScope(scope)}.`, 'Check the name and variant with smartui_list_screenshots.');
    }
    const inScope = screenshots.filter((s) => NEEDS_REVIEW.has(s.status) && matchesScope(s, scope));
    // Each screenshot planned costs several requests, so a review takes a bounded number and names the rest.
    const planned = inScope.slice(0, this.maxScreenshots);
    const unplanned = inScope.slice(this.maxScreenshots);
    // The build's AI summary, when one is stored, already groups its changes; reading it costs nothing. Without one
    // (most builds: the summary is a paid feature), or when it cannot be read, the review groups the changes itself.
    const ai = this.deps.aiSummary ? await this.deps.aiSummary(scope.projectId, scope.buildId).catch(() => null) : null;
    const summary = ai?.state === 'ready' ? ai.summary : null;
    const inSummary = new Set(Object.values(summary?.categories ?? {}).flatMap((changes) => changes.flatMap((c) => c.screenshots.map((s) => s.id))));

    const own: ScreenshotPlanInput[] = [];
    const shots = new Map<string, AIPlanShot>();
    for (const screenshot of planned) {
      stopIfCancelled();
      if (summary && screenshot.status !== 'new' && inSummary.has(screenshot.id)) {
        shots.set(screenshot.id, { screenshot, variant: variantOf(screenshot), areas: (await this.deps.evidence.areas(screenshot)).areas });
      } else {
        own.push(await this.planInput(screenshot));
      }
    }
    const fromAI = summary ? planAIGroups(summary, shots) : { groups: [], uncovered: new Map<string, Area[]>() };
    // A change the summary does not describe is still a change: its areas are judged as their own groups.
    const leftOut: ScreenshotPlanInput[] = [...fromAI.uncovered].map(([id, areas]) => {
      const shot = shots.get(id)!;
      return { screenshot: shot.screenshot, variant: shot.variant, areas: areas.map((area) => ({ area, changes: null })) };
    });
    const rest = planGroups([...own, ...leftOut], Number.MAX_SAFE_INTEGER).groups.map((group) =>
      group.kind === 'pixel_change' && group.members.every((m) => shots.has(m.screenshotId))
        ? { ...group, summary: `Change in "${group.members[0]?.screenshotName ?? ''}" that the AI summary does not describe` }
        : group,
    );
    const all = [...fromAI.groups, ...rest];
    const suffix = groupTag(keyOf(scope));
    const groups = all.slice(0, this.maxGroups).map((group, index) => ({ ...group, id: `g${index + 1}${suffix ? `-${suffix}` : ''}` }));
    const cut = all.slice(this.maxGroups);
    const truncatedScreenshotIds = [...new Set([...cut.flatMap((group) => group.members.map((m) => m.screenshotId)), ...unplanned.map((s) => s.id)])];
    const at = this.now().toISOString();
    const file: ReviewFile = {
      version: 1,
      projectId: scope.projectId,
      buildId: scope.buildId,
      buildName: build.name,
      buildType: build.type ?? null,
      projectCategory: build.category ?? null,
      scope: { screenshotName: scope.screenshotName ?? null, variant: scope.variant ?? null },
      createdAt: at,
      updatedAt: at,
      evidence: {},
      history: {},
      planned: Object.fromEntries(inScope.map((s) => [s.id, s.revision])),
      groups,
      truncatedGroups: cut.length,
      truncatedScreenshotIds,
      unplannedScreenshots: unplanned.length,
      groupedBy: fromAI.groups.length > 0 ? 'ai_summary' : 'page_changes',
      aiSummary:
        summary && ai
          ? {
              status: ai.status.status,
              text: summary.text,
              riskScore: summary.riskScore,
              riskBand: summary.riskBand,
              screenshotsAnalysed: summary.classifiedScreenshots,
              screenshotsWithLikelyBugs: summary.likelyBugScreenshots,
            }
          : null,
    };
    return { file, ai };
  }

  private async planInput(screenshot: Screenshot): Promise<ScreenshotPlanInput> {
    const variant = variantOf(screenshot);
    if (screenshot.status === 'new') return { screenshot, variant, areas: [] };
    const { areas } = await this.deps.evidence.areas(screenshot);
    // Every change is planned: one cut from the list would never be judged, and the review could still pass.
    const dom = await this.deps.evidence.domChanges(screenshot, areas, { maxChanges: Number.MAX_SAFE_INTEGER });
    // An area another area's change accounts for is judged through that change, not as a pixel change of its own.
    const own = areas.filter((area) => (dom.byArea.get(area.id)?.sameAs.length ?? 0) === 0);
    return { screenshot, variant, areas: own.map((area) => ({ area, changes: dom.byArea.get(area.id)?.changes ?? null })) };
  }
}

function variantOf(screenshot: Screenshot): string {
  if (screenshot.document) return `page ${screenshot.document.page}`;
  return [screenshot.browser, screenshot.viewport].filter(Boolean).join(' ') || 'default';
}

function matchesScope(screenshot: Screenshot, scope: Pick<ReviewScope, 'screenshotName' | 'variant'>): boolean {
  const name = scope.screenshotName?.toLowerCase();
  const variant = scope.variant?.toLowerCase();
  return (!name || screenshot.name.toLowerCase() === name) && (!variant || variantOf(screenshot).toLowerCase().includes(variant));
}

interface ScopeLike {
  screenshotName?: string | null | undefined;
  variant?: string | null | undefined;
}

// The part of a group id that names its review; empty for the review of the whole build.
function groupTag(scope: ReviewScopeKey): string {
  return scopeTag(scope);
}

function keyOf(scope: ScopeLike): ReviewScopeKey {
  return { screenshotName: scope.screenshotName ?? null, variant: scope.variant ?? null };
}

// A name or variant in another case is the same scope: that is how the review's file is named too.
function sameScope(a: ScopeLike, b: ScopeLike): boolean {
  const lower = (value: string | null | undefined) => (value ?? '').toLowerCase();
  return lower(a.screenshotName) === lower(b.screenshotName) && lower(a.variant) === lower(b.variant);
}

function describeScope(scope: ScopeLike): string {
  const parts: string[] = [];
  if (scope.screenshotName) parts.push(`screenshot "${scope.screenshotName}"`);
  if (scope.variant) parts.push(`variant "${scope.variant}"`);
  return parts.length ? parts.join(' and ') : 'the whole build';
}
