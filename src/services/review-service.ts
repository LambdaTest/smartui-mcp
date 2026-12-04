import { REVIEW } from '../constants/index.js';
import type { Area, Screenshot } from '../domain/types.js';
import { stopIfCancelled } from '../mcp/cancellation.js';
import { NotFoundError } from '../errors.js';
import { planAIGroups, type AIPlanShot } from '../review/ai-planning.js';
import type { ReviewFile, ReviewGroup } from '../review/model.js';
import { planGroups, type ScreenshotPlanInput } from '../review/planning.js';
import type { ReviewStore } from '../review/review-store.js';
import { checkFinding, summarize, toFinding, type FindingInput, type ReviewSummary } from '../review/verdicts.js';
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
    return this.deps.store.withLock(scope.projectId, scope.buildId, async () => {
      const existing = restart ? null : await this.deps.store.load(scope.projectId, scope.buildId);
      if (existing) return { file: existing, next: existing.groups.find((g) => !g.finding) ?? null, created: false, ai: null };
      const { file, ai } = await this.plan(scope);
      await this.deps.store.save(file);
      return { file, next: file.groups.find((g) => !g.finding) ?? null, created: true, ai };
    });
  }

  async recordEvidence(projectId: string, buildId: string, screenshotId: string, areaIds: readonly string[]): Promise<void> {
    if (areaIds.length === 0) return;
    await this.deps.store.withLock(projectId, buildId, async () => {
      const file = await this.deps.store.load(projectId, buildId);
      if (!file) return;
      const seen = new Set([...(file.evidence[screenshotId] ?? []), ...areaIds]);
      file.evidence[screenshotId] = [...seen];
      file.updatedAt = this.now().toISOString();
      await this.deps.store.save(file);
    });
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
      return { file, next: file.groups.find((g) => !g.finding) ?? null, created: false, ai: null };
    });
  }

  async finish(projectId: string, buildId: string): Promise<{ file: ReviewFile; summary: ReviewSummary }> {
    const file = await this.requireFile(projectId, buildId);
    return { file, summary: summarize(file) };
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
    const { build, screenshots } = await this.deps.api.getBuildScreenshots(scope.projectId, scope.buildId, undefined, { fresh: true });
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
      scope: { screenshotName: scope.screenshotName ?? null, variant: scope.variant ?? null },
      createdAt: at,
      updatedAt: at,
      evidence: {},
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

function matchesScope(screenshot: Screenshot, scope: ReviewScope): boolean {
  const name = scope.screenshotName?.toLowerCase();
  const variant = scope.variant?.toLowerCase();
  return (!name || screenshot.name.toLowerCase() === name) && (!variant || variantOf(screenshot).toLowerCase().includes(variant));
}
