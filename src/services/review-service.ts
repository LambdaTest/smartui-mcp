import { REVIEW } from '../constants/index.js';
import type { Area, Screenshot } from '../domain/types.js';
import { stopIfCancelled } from '../mcp/cancellation.js';
import { InvalidInputError, NotFoundError } from '../errors.js';
import { planAIGroups, type AIPlanShot } from '../review/ai-planning.js';
import type { HistoryRead, ReviewFile, ReviewGroup } from '../review/model.js';
import { planGroups, type ScreenshotPlanInput } from '../review/planning.js';
import type { ReviewStore } from '../review/review-store.js';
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
  // Set when the review covers more than was asked for: the part asked for, and how far that part is.
  part: { scope: ReviewFile['scope']; total: number; reviewed: number } | null;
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
    const progress = await this.nextLocked(scope, restart);
    // Asked outside the lock: it is a request to SmartUI, and other calls on this review must not wait for it.
    return progress.created ? progress : { ...progress, changed: await this.changedSince(progress.file) };
  }

  private async nextLocked(scope: ReviewScope, restart: boolean): Promise<ReviewProgress> {
    return this.deps.store.withLock(scope.projectId, scope.buildId, async () => {
      const existing = restart ? null : await this.deps.store.load(scope.projectId, scope.buildId);
      if (existing) {
        const unjudged = (groups: readonly ReviewGroup[]) => groups.find((g) => !g.finding) ?? null;
        if (sameScope(existing.scope, scope)) return { file: existing, next: unjudged(existing.groups), created: false, ai: null, changed: null, part: null, discardedFindings: 0 };
        // One review is stored per build. A review that already covers what is asked for is continued on that part,
        // so looking at one page does not cost the review of the whole build.
        if (covers(existing.scope, scope)) {
          const inPart = existing.groups.filter((group) => group.members.some((member) => memberMatches(member, scope)));
          const part = { scope: { screenshotName: scope.screenshotName ?? null, variant: scope.variant ?? null }, total: inPart.length, reviewed: inPart.filter((g) => g.finding).length };
          return { file: existing, next: unjudged(inPart), created: false, ai: null, changed: null, part, discardedFindings: 0 };
        }
        // The open review is narrower than what is asked for, and resuming it would silently leave the rest out.
        throw new InvalidInputError(
          `A review of build ${scope.buildId} is already in progress for ${describeScope(existing.scope)} only, but you asked for ${describeScope(scope)}.`,
          'Finish or read that review, or pass restart: true to plan one for the wider scope. That discards the findings recorded so far, and the user is asked first when there are any.',
        );
      }
      // What a restart replaces; a file that cannot be read holds nothing that can be kept.
      const replaced = restart ? await this.deps.store.load(scope.projectId, scope.buildId).catch(() => null) : null;
      const { file, ai } = await this.plan(scope);
      await this.deps.store.save(file);
      return { file, next: file.groups.find((g) => !g.finding) ?? null, created: true, ai, changed: null, part: null, discardedFindings: replaced?.groups.filter((g) => g.finding).length ?? 0 };
    });
  }

  async recordEvidence(projectId: string, buildId: string, screenshotId: string, areaIds: readonly string[]): Promise<void> {
    if (areaIds.length === 0) return;
    await this.deps.store.withLock(projectId, buildId, async () => {
      const file = await this.open(projectId, buildId);
      if (!file) return;
      const seen = new Set([...(file.evidence[screenshotId] ?? []), ...areaIds]);
      file.evidence[screenshotId] = [...seen];
      file.updatedAt = this.now().toISOString();
      await this.deps.store.save(file);
    });
  }

  // What a history read without element ids found for a screenshot of a build under review, which a dynamic verdict
  // is checked against. Of two reads of one element the one over more builds is kept: a later read over fewer
  // builds must not undo what a longer one showed.
  async recordHistory(projectId: string, buildId: string, screenshotId: string, read: HistoryRead): Promise<void> {
    await this.deps.store.withLock(projectId, buildId, async () => {
      const file = await this.open(projectId, buildId);
      if (!file) return;
      const elements = { ...file.history[screenshotId]?.elements };
      for (const [id, element] of Object.entries(read.elements)) {
        if (!elements[id] || element.compared >= elements[id].compared) elements[id] = element;
      }
      file.history[screenshotId] = { complete: read.complete, elements };
      file.updatedAt = this.now().toISOString();
      await this.deps.store.save(file);
    });
  }

  // The open review a read is noted in, if there is one. A review file that cannot be read is the review tools'
  // to report; reading evidence or history must not fail over it.
  private async open(projectId: string, buildId: string): Promise<ReviewFile | null> {
    return this.deps.store.load(projectId, buildId).catch(() => null);
  }

  async submit(projectId: string, buildId: string, groupId: string, input: FindingInput): Promise<ReviewProgress> {
    return this.deps.store.withLock(projectId, buildId, async () => {
      const file = await this.requireFile(projectId, buildId);
      const group = file.groups.find((g) => g.id === groupId);
      if (!group) throw new NotFoundError(`Group ${groupId} is not in this review.`, 'Use the group_id that smartui_get_review_next returned.');
      checkFinding(file, group, input);
      group.finding = toFinding(input, this.now());
      file.updatedAt = this.now().toISOString();
      await this.deps.store.save(file);
      return { file, next: file.groups.find((g) => !g.finding) ?? null, created: false, ai: null, changed: null, part: null, discardedFindings: 0 };
    });
  }

  async finish(projectId: string, buildId: string): Promise<{ file: ReviewFile; summary: ReviewSummary; changed: BuildChange | null }> {
    const file = await this.requireFile(projectId, buildId);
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

  // The saved review of a build, if there is one; nothing is changed.
  async saved(projectId: string, buildId: string): Promise<ReviewFile | null> {
    return this.deps.store.load(projectId, buildId).catch(() => null);
  }

  async reset(projectId: string, buildId: string): Promise<boolean> {
    return this.deps.store.withLock(projectId, buildId, async () => {
      const file = await this.deps.store.load(projectId, buildId).catch(() => null);
      const removed = await this.deps.store.remove(projectId, buildId);
      if (file) await this.deps.files?.removeCrops(screenshotIdsOf(file));
      return removed;
    });
  }

  private async requireFile(projectId: string, buildId: string): Promise<ReviewFile> {
    const file = await this.deps.store.load(projectId, buildId);
    if (!file) throw new NotFoundError(`No review has been started for build ${buildId}.`, 'Start one with smartui_get_review_next.');
    return file;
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
    const groups = all.slice(0, this.maxGroups).map((group, index) => ({ ...group, id: `g${index + 1}` }));
    const cut = all.slice(this.maxGroups);
    const truncatedScreenshotIds = [...new Set([...cut.flatMap((group) => group.members.map((m) => m.screenshotId)), ...unplanned.map((s) => s.id)])];
    const at = this.now().toISOString();
    const file: ReviewFile = {
      version: 1,
      projectId: scope.projectId,
      buildId: scope.buildId,
      buildName: build.name,
      buildType: build.type ?? null,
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

// Whether a review planned for one scope already holds everything in another: the whole build holds any part of it,
// and one screenshot name holds its variants.
function covers(open: ScopeLike, asked: ScopeLike): boolean {
  if (open.variant) return false;
  return !open.screenshotName || open.screenshotName.toLowerCase() === asked.screenshotName?.toLowerCase();
}

function memberMatches(member: ReviewGroup['members'][number], scope: ScopeLike): boolean {
  const name = scope.screenshotName?.toLowerCase();
  const variant = scope.variant?.toLowerCase();
  return (!name || member.screenshotName.toLowerCase() === name) && (!variant || member.variant.toLowerCase().includes(variant));
}

function sameScope(a: ScopeLike, b: ScopeLike): boolean {
  return (a.screenshotName ?? null) === (b.screenshotName ?? null) && (a.variant ?? null) === (b.variant ?? null);
}

function describeScope(scope: ScopeLike): string {
  const parts: string[] = [];
  if (scope.screenshotName) parts.push(`screenshot "${scope.screenshotName}"`);
  if (scope.variant) parts.push(`variant "${scope.variant}"`);
  return parts.length ? parts.join(' and ') : 'the whole build';
}
