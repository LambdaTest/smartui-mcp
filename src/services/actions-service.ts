import { screenshotLocation } from '../domain/artefact-path.js';
import { MAX_REGION_FRACTION, MIN_REGION_AREA_PX, proposeRegions, type RegionProposal, type SkippedProposal } from '../domain/region-proposals.js';
import { layoutRegionsOffered, newRegionRecord, regionId, REGION_TYPE_NAMES, regionTypesConflict, toRegion, typedRegionIdleIn, type AIDiff, type Region, type RegionType, type ScreenshotMapping } from '../domain/regions.js';
import type { Box, Build, Screenshot, ScreenshotStatus } from '../domain/types.js';
import { AppError, ErrorCode, InvalidInputError, NotFoundError } from '../errors.js';
import { stopIfCancelled } from '../mcp/cancellation.js';
import { requireFound, type AIHiddenByRule, type AIIgnoreRule, type AIScreenshotChange, type AISummary, type AISummaryChange, type AISummaryStatus, type RegionSaveReport, type SmartUIApi } from '../smartui/smartui-api.js';
import type { EvidenceService, ScreenshotRef } from './evidence-service.js';

export interface StatusTargets {
  screenshotIds?: readonly string[] | undefined;
  wholeBuild?: boolean | undefined;
  // Every page of this PDF that still waits for a decision.
  document?: string | undefined;
  // Also change named screenshots that already have another decision, such as rejected to approved.
  includeDecided?: boolean | undefined;
}

export interface StatusPlan {
  build: Build;
  // The screenshots the change will be made to.
  screenshots: Screenshot[];
  // Named screenshots left alone: already in the wanted status, or already decided otherwise.
  alreadyDone: Screenshot[];
  decidedOtherwise: Screenshot[];
  notFound: string[];
  // For a whole build or a whole document: every screenshot the request covered, waiting for a decision or not.
  inScope: Screenshot[] | null;
}

export interface StatusChangeResult {
  changed: Screenshot[];
  unchanged: Screenshot[];
  notFound: string[];
  alreadyDone: Screenshot[];
  decidedOtherwise: Screenshot[];
  // Set when the change was sent but could not be completed or confirmed; says what is known.
  incomplete: string | null;
  // For a whole build or a whole document: every screenshot the request covered, so an empty result can say why it is empty.
  inScope: Screenshot[] | null;
  // approve-move only: screenshots that were already approved, so they were only moved to the baseline.
  approvedBefore: Screenshot[];
}

// Many MCP clients give up on a call after 60 seconds, and a call that is given up on is lost even if it finishes.
// So nothing waits longer than this for SmartUI to finish something; it reports "still running" instead.
const WAIT = { AI_DIFF_MS: 40_000, COMPARISON_MS: 40_000 } as const;

const AI_SUMMARY_RUNNING = 'inprogress';

export interface AIBuildSummaryResult {
  build: Build;
  state: 'ready' | 'processing' | 'none';
  status: AISummaryStatus;
  summary: AISummary | null;
}

export interface AISummaryView extends AIBuildSummaryResult {
  hidden: AIHiddenByRule[];
  // null when the rules could not be listed
  rules: AIIgnoreRule[] | null;
}

// A build is changed in requests of this many screenshots, up to this many in one call.
const STATUS_BATCH = 100;
export const MAX_STATUS_CHANGE = 1_000;
// A region that overlaps a saved one this much covers the same place.
const SAME_REGION_OVERLAP = 0.9;

// Where a screenshot stands once SmartUI has compared it again after a region change. settled is false when the
// comparison was still running at the end of the wait, and the status is then the last one read.
export interface ScreenshotAfter {
  status: ScreenshotStatus;
  mismatchPercentage: number | null;
  settled: boolean;
}

export type RegionTarget = { rect: Box } | { elementId: string };

export interface ActionsServiceDeps {
  api: SmartUIApi;
  evidence: EvidenceService;
  // The approver value sent with a decision: 'user', so SmartUI records the signed-in account.
  approver: () => string;
  sleep?: (ms: number) => Promise<void>;
  aiDiffPollMs?: number;
  aiDiffWaitMs?: number;
  settlePollMs?: number;
  settleWaitMs?: number;
}

export type Decision = 'approve' | 'reject' | 'approve-move';

const OPEN_STATUSES = new Set<ScreenshotStatus>(['changes_found', 'under_review', 'new']);
const APPROVED_STATUSES = new Set<ScreenshotStatus>(['approved', 'moved']);
const REJECTED_STATUSES = new Set<ScreenshotStatus>(['rejected']);
const DECIDED_STATUSES = new Set<ScreenshotStatus>([...APPROVED_STATUSES, ...REJECTED_STATUSES]);
// The status that means the decision is fully applied (polled for, counted as changed); for approve-move that is moved alone, so approved-not-moved reads as not done.
const DONE_STATUS: Record<Decision, ScreenshotStatus> = {
  approve: 'approved',
  reject: 'rejected',
  'approve-move': 'moved',
};
// The statuses a decision can act on. approve-move also acts on an approved screenshot: re-approving is a no-op,
// and the point of the call is to move it into the baseline.
const ACTIONABLE: Record<Decision, ReadonlySet<ScreenshotStatus>> = {
  approve: OPEN_STATUSES,
  reject: OPEN_STATUSES,
  'approve-move': new Set<ScreenshotStatus>([...OPEN_STATUSES, 'approved']),
};

export interface RegionAddOptions {
  // PDF pages only: save on every page of the document.
  allPages?: boolean | undefined;
  // Web and app screenshots: also save a pixel region on the other browsers at this viewport.
  allBrowsers?: boolean | undefined;
  // The other browsers' screenshot ids the user was asked about; the save goes to exactly these or not at all.
  expectedBrowsers?: string[] | undefined;
  // Floating regions only: how far, in pixels, the content may move in any direction.
  floatBy?: number | undefined;
}


const NO_BASELINE = 'it has no baseline yet';
// hadIt: the browser already held a region with this id before the save, so finding it there afterwards proves nothing.
type SkippedVariant = SkippedBrowser & { screenshotId: string; hadIt: boolean };

// A browser the region was not copied to, and why.
export interface SkippedBrowser {
  browser: string;
  reason: string;
}

// SmartUI adds two kinds of region when it reads a screenshot's regions: ones from ignoreDOM and selectDOM in the
// test code, and ones from the project's settings. They are not stored on the build, so a save never sends them back;
// sent back, they would be stored as drawn regions, and copied to other browsers by an apply-to-all save.
const DOM_BOX = 'domBox';
const PROJECT_BOX = 'projectBox';
function storedOnBuild(region: Region): boolean {
  return region.raw['boxType'] !== DOM_BOX && region.raw['boxType'] !== PROJECT_BOX;
}

// A region SmartUI adds from the test code can share the id of a stored one, in either order; the stored one is meant.
function regionById(mapping: ScreenshotMapping, regionId: string): Region | undefined {
  return mapping.regions.find((r) => r.id === regionId && storedOnBuild(r)) ?? mapping.regions.find((r) => r.id === regionId);
}

function grow(box: Box, by: number, image: { width: number; height: number }): Box {
  const x = Math.max(0, box.x - by);
  const y = Math.max(0, box.y - by);
  return { x, y, width: Math.min(image.width, box.x + box.width + by) - x, height: Math.min(image.height, box.y + box.height + by) - y };
}

export interface AddRegionResult {
  screenshot: Screenshot;
  regions: Region[];
  added: Region;
  anchored: boolean;
  appliedTo: RegionSaveReport['anchored'];
  // For all_browsers: where the region was read back, where it was sent but is missing, and where it was not sent.
  otherBrowsers: { savedOn: string[]; notSavedOn: string[]; unconfirmedOn: string[]; skipped: SkippedBrowser[] };
  // True when the region's type is applied only by Smart Ignore and this build is compared strictly.
  strictBuild: boolean;
  after: ScreenshotAfter;
  verified: boolean;
}

export class ActionsService {
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: ActionsServiceDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // What a status change would do, without doing it. A whole build is resolved to its open ids, because the
  // build-level activities also flip screenshots already decided; a named screenshot that already has another
  // decision is left alone unless that was asked for, so a rejection is never turned into an approval in passing.
  async statusTargets(projectId: string, buildId: string, decision: Decision, targets: StatusTargets): Promise<StatusPlan> {
    if ([targets.screenshotIds?.length, targets.wholeBuild, targets.document].filter(Boolean).length !== 1) {
      throw new InvalidInputError('Give exactly one of screenshot_ids, document, or whole_build: true.');
    }
    const build = requireFound(await this.deps.api.getBuild(projectId, buildId), `Build ${buildId} was not found in project ${projectId}.`);
    if (build.status === 'running') {
      throw new InvalidInputError(`Build ${build.name || buildId} is still running, so its screenshots are not all compared yet.`, 'Wait until smartui_get_build shows it finished, then decide.');
    }
    // Checked during planning, before any confirmation, so the user is not asked to approve a move the build cannot do.
    if (decision === 'approve-move' && !build.baselineBuildId) {
      throw new InvalidInputError(`Build ${build.name || buildId} has no baseline build to move screenshots into.`, 'Approve the screenshots instead, or set a baseline for the project first.');
    }
    const before = (await this.deps.api.getBuildScreenshots(projectId, buildId, undefined, { fresh: true })).screenshots;
    if (targets.document && !before.some((s) => s.document?.name === targets.document)) {
      throw new NotFoundError(`Build ${buildId} has no PDF named "${targets.document}".`, 'Use smartui_list_screenshots to see the document names.');
    }
    const done = DONE_STATUS[decision];
    const actionable = ACTIONABLE[decision];
    const named = targets.screenshotIds?.length ? [...new Set(targets.screenshotIds)] : null;
    const notFound = (named ?? []).filter((id) => !before.some((s) => s.id === id));
    const candidates = named ? before.filter((s) => named.includes(s.id)) : before.filter((s) => actionable.has(s.status) && (!targets.document || s.document?.name === targets.document));
    const alreadyDone = candidates.filter((s) => s.status === done);
    const open = candidates.filter((s) => s.status !== done && actionable.has(s.status));
    const decided = candidates.filter((s) => s.status !== done && !actionable.has(s.status));
    const screenshots = targets.includeDecided ? [...open, ...decided] : open;
    if (screenshots.length > MAX_STATUS_CHANGE) {
      throw new InvalidInputError(`This would change ${screenshots.length} screenshots; one call changes at most ${MAX_STATUS_CHANGE}.`, 'Narrow it with document or screenshot_ids and repeat.');
    }
    const inScope = named ? null : before.filter((s) => !targets.document || s.document?.name === targets.document);
    return { build, screenshots, alreadyDone, decidedOtherwise: targets.includeDecided ? [] : decided, notFound, inScope };
  }

  // With confirmedIds, the change is made to exactly the screenshots the user was shown, minus any that have been
  // decided since; nothing that appeared in the build after the question is swept in.
  async changeStatus(projectId: string, buildId: string, decision: Decision, targets: StatusTargets, confirmedIds?: readonly string[]): Promise<StatusChangeResult> {
    const plan = await this.statusTargets(projectId, buildId, decision, targets);
    const { build, notFound, alreadyDone, decidedOtherwise, inScope } = plan;
    const screenshots = confirmedIds ? plan.screenshots.filter((s) => confirmedIds.includes(s.id)) : plan.screenshots;
    const known = screenshots.map((s) => s.id);
    // Nothing is reported as moved until it reads back as moved.
    const nothing = { changed: [], unchanged: [], notFound, alreadyDone, decidedOtherwise, incomplete: null, inScope, approvedBefore: [] };
    if (known.length === 0) return nothing;
    if (decision === 'approve-move' && !build.baselineBuildId) {
      throw new AppError(ErrorCode.InvalidInput, `Build ${buildId} has no baseline build to move screenshots into.`);
    }
    let incomplete: string | null = null;
    let sent = 0;
    for (let start = 0; start < known.length; start += STATUS_BATCH) {
      try {
        await this.deps.api.updateScreenshots({
          activity: decision,
          projectId,
          buildId,
          baselineBuildId: build.baselineBuildId,
          screenshotIds: known.slice(start, start + STATUS_BATCH),
          approver: this.deps.approver(),
        });
        sent = Math.min(known.length, start + STATUS_BATCH);
      } catch (error) {
        // Nothing sent yet: a plain failure. Otherwise part of the change is made, and saying "failed" would
        // invite sending all of it again.
        if (sent === 0 && !(error instanceof AppError && error.hint?.includes('may have been applied'))) throw error;
        incomplete = `The request for screenshots ${start + 1} to ${Math.min(known.length, start + STATUS_BATCH)} of ${known.length} did not complete (${error instanceof Error ? error.message : String(error)}). The statuses below are what SmartUI shows now.`;
        break;
      }
    }
    const done = DONE_STATUS[decision];
    let after: Screenshot[];
    try {
      after = await this.readBack(projectId, buildId, known, [done]);
    } catch (error) {
      // The change was sent; only the check failed. Reporting an error here would get it sent again.
      return { ...nothing, unchanged: [], incomplete: `The change was sent for ${sent} screenshot(s), but their new status could not be read back (${error instanceof Error ? error.message : String(error)}). Read it with smartui_list_screenshots before doing anything else.` };
    }
    // approve-move settles the move after the approval, so a screenshot read back as approved (not moved) is reported as unchanged with a note, never as moved.
    const pendingMove = decision === 'approve-move' ? after.filter((s) => s.status === 'approved') : [];
    if (pendingMove.length > 0 && !incomplete) {
      incomplete = `${pendingMove.length} screenshot(s) were approved, but the move to the baseline has not completed yet. Read smartui_list_screenshots to confirm they show as moved before relying on it; do not repeat this call.`;
    }
    const changed = after.filter((s) => s.status === done);
    // approve-move only: the screenshots that were approved before and now read back as moved.
    const wasApproved = new Set(decision === 'approve-move' ? screenshots.filter((s) => s.status === 'approved').map((s) => s.id) : []);
    const approvedBefore = changed.filter((s) => wasApproved.has(s.id));
    return {
      changed,
      unchanged: after.filter((s) => s.status !== done),
      notFound,
      alreadyDone,
      decidedOtherwise,
      incomplete,
      inScope,
      approvedBefore,
    };
  }

  async regions(ref: ScreenshotRef): Promise<{ screenshot: Screenshot; mapping: ScreenshotMapping }> {
    const screenshot = await this.deps.evidence.findScreenshot(ref);
    return { screenshot, mapping: await this.mappingFor(ref, screenshot) };
  }

  async proposeRegions(
    ref: ScreenshotRef,
    type: RegionType,
    areaIds?: readonly string[],
    elementIds?: readonly string[],
  ): Promise<{ screenshot: Screenshot; canAnchor: boolean; proposals: RegionProposal[]; skipped: SkippedProposal[] }> {
    const screenshot = await this.deps.evidence.findScreenshot(ref);
    const { areas } = await this.deps.evidence.areas(screenshot);
    const selected = areaIds ? areas.filter((a) => areaIds.includes(a.id)) : areas;
    const [dom, elements, image, canAnchorProject] = await Promise.all([
      this.deps.evidence.domChanges(screenshot, selected),
      this.deps.evidence.currentElements(screenshot),
      this.requireImageSize(screenshot),
      this.anchoringSupported(ref),
    ]);
    const canAnchor = canAnchorProject && elements !== null;
    const perArea = selected.map((area) => ({ area, changes: dom.byArea.get(area.id)?.changes ?? null }));
    const result = proposeRegions(perArea, elements, { screenshotName: screenshot.name, regionType: type, canAnchor, image, isDocument: screenshot.document !== null });
    // An area can hold several changes; a caller that names elements wants a region for those and no others.
    const wanted = (elementId: string | null | undefined) => !elementIds || (elementId != null && elementIds.includes(elementId));
    return { screenshot, canAnchor, proposals: result.proposals.filter((p) => wanted(p.element?.elementId)), skipped: result.skipped.filter((s) => wanted(s.elementId)) };
  }

  async addRegion(
    ref: ScreenshotRef,
    target: RegionTarget,
    type: RegionType,
    options: RegionAddOptions = {},
  ): Promise<AddRegionResult> {
    return this.oneAtATime(ref, () => this.addRegionNow(ref, target, type, options));
  }

  private readonly edits = new Map<string, Promise<unknown>>();

  // Regions are saved as a whole list, so two edits of one screenshot at once would each save a list without the
  // other's change. Edits from this server wait for each other; an edit made in the dashboard at the same moment
  // can still be overwritten, as SmartUI offers no way to save only if nothing changed.
  // One save can also write the lists of the screenshot's other browsers, viewports or pages, so edits wait per
  // screenshot name (or document), not per screenshot.
  private async oneAtATime<T>(ref: ScreenshotRef, work: () => Promise<T>): Promise<T> {
    // A screenshot that is not in the build waits on its own id; the work then reports that it is missing. Any other
    // failure to look it up stops the edit here: running it without knowing its name would run it outside the lock.
    const name = await this.deps.evidence.findScreenshot(ref).then(
      (shot) => `name:${shot.document?.name ?? shot.name}`,
      (error: unknown) => {
        if (error instanceof NotFoundError) return `id:${ref.screenshotId}`;
        throw error;
      },
    );
    const key = `${ref.buildId}|${name}`;
    const run = (this.edits.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => undefined);
    this.edits.set(key, tail);
    void tail.then(() => {
      if (this.edits.get(key) === tail) this.edits.delete(key);
    });
    return run;
  }

  // Asked before the user is, so that nobody confirms a change that is then refused.
  async checkAdd(
    ref: ScreenshotRef,
    target: RegionTarget,
    type: RegionType,
    options: RegionAddOptions = {},
  ): Promise<{ anchored: boolean; otherBrowsers: string[]; otherScreenshotIds: string[]; skipped: SkippedBrowser[]; resolution: string; strictBuild: boolean }> {
    const { anchored, siblings, skipped, mapping, strictBuild } = await this.checkedAdd(ref, target, type, options);
    return { anchored, otherBrowsers: siblings.map((m) => m.browser), otherScreenshotIds: siblings.map((m) => m.currentScreenshotId), skipped: skipped.map(({ browser, reason }) => ({ browser, reason })), resolution: mapping.resolution, strictBuild };
  }

  private async checkedAdd(ref: ScreenshotRef, target: RegionTarget, type: RegionType, options: RegionAddOptions) {
    const { screenshot, mapping } = await this.regions(ref);
    // SmartUI drops select regions from a screenshot that also has plain ignore regions, so those two are never mixed;
    // ignore-colours, layout and floating regions sit beside either.
    const other = mapping.regions.find((r) => regionTypesConflict(r.type, type));
    if (other) {
      throw new InvalidInputError(
        `This screenshot has ${other.type} regions, and SmartUI uses either ignore or select regions on a screenshot, not both.`,
        `Remove the ${other.type} regions with smartui_edit_region (action remove) first, or add another ${other.type} region.`,
      );
    }
    // The dashboard offers layout regions wherever the screenshot was taken with its page structure (web and PDF).
    if (type === 'layout' && !layoutRegionsOffered(mapping.testType)) {
      throw new InvalidInputError(
        `Layout regions need the page structure, which SmartUI does not capture for ${mapping.testType} screenshots.`,
        'Use ignore_colors, ignore or floating.',
      );
    }
    if ((type === 'floating') !== (options.floatBy !== undefined)) {
      throw new InvalidInputError(type === 'floating' ? 'A floating region needs float_by: how far, in pixels, the content may move.' : 'float_by is for floating regions only.');
    }
    const image = await this.requireImageSize(screenshot);
    const resolved = await this.resolveTarget(ref, screenshot, target);
    const anchored = resolved.anchored;
    if (resolved.rect.x + resolved.rect.width > image.width || resolved.rect.y + resolved.rect.height > image.height) {
      throw new InvalidInputError(`The region falls outside the ${image.width}x${image.height} screenshot.`);
    }
    // A floating region is the content grown by float_by on every side, kept inside the image; the content is stored with it.
    const content = type === 'floating' ? resolved.rect : undefined;
    const rect = content ? grow(content, options.floatBy ?? 0, image) : resolved.rect;
    if (rect.x + rect.width > image.width || rect.y + rect.height > image.height) {
      throw new InvalidInputError(`The region falls outside the ${image.width}x${image.height} screenshot.`);
    }
    if (rect.width * rect.height > MAX_REGION_FRACTION * image.width * image.height) {
      throw new InvalidInputError('The region covers more than half of the screenshot, which would hide real changes.', 'Pick a smaller element or rectangle.');
    }
    if (rect.width * rect.height < MIN_REGION_AREA_PX) {
      throw new InvalidInputError(`The region is smaller than ${MIN_REGION_AREA_PX} square pixels.`, 'Pick the element or area that actually changes.');
    }
    // The same place is often asked for twice: once per browser, though one save reaches them all, or again after
    // a save whose answer was lost. A second copy would also share the first one's id.
    const same = mapping.regions.find((r) => r.type === type && overlapShare(r.rect, rect) >= SAME_REGION_OVERLAP);
    if (same) {
      throw new InvalidInputError(`A ${REGION_TYPE_NAMES[type]} region already covers this place on the screenshot (${same.id}).`, 'Nothing needs adding. An element region saved from one browser is applied to the others as well.');
    }
    // The limit is on what the screenshot stops comparing, so regions already saved count towards it.
    if (type === 'ignore') {
      const already = mapping.regions.filter((r) => r.type === 'ignore').reduce((sum, r) => sum + r.rect.width * r.rect.height, 0);
      if (already + rect.width * rect.height > MAX_REGION_FRACTION * image.width * image.height) {
        throw new InvalidInputError(
          'With the ignore regions already saved, more than half of the screenshot would stop being compared.',
          'Remove a region that is no longer needed first, or pick a smaller one.',
        );
      }
    }
    if (options.allPages && !screenshot.document) {
      throw new InvalidInputError('all_pages applies to PDF pages only.', 'Leave it out for a web or app screenshot.');
    }
    if (options.allBrowsers && screenshot.document) {
      throw new InvalidInputError('all_browsers applies to web and app screenshots only.', 'For a PDF page, use all_pages.');
    }
    // An anchored region already reaches every browser and viewport; a pixel region is copied to the other browsers at this viewport.
    const { siblings, skipped } = options.allBrowsers && !anchored ? await this.siblingsFor(ref, screenshot, mapping, rect, type) : { siblings: [], skipped: [] };
    if (options.allBrowsers && !anchored && siblings.length === 0) {
      const why = skipped.length > 0 ? ` ${skipped.map((s) => `${s.browser}: ${s.reason}`).join('; ')}.` : '';
      throw new InvalidInputError(`No other browser of "${screenshot.name}" at ${mapping.resolution} can take this region.${why}`, 'Leave all_browsers out.');
    }
    if (options.expectedBrowsers) {
      const asked = [...options.expectedBrowsers].sort().join(',');
      if (asked !== siblings.map((m) => m.currentScreenshotId).sort().join(',')) {
        throw new InvalidInputError('The other browsers of this screenshot changed after the question was asked, so nothing was saved.', 'Ask again with the same input.');
      }
    }
    // Saved either way, as later builds may be compared with Smart Ignore; but on a strict build it changes nothing now.
    const strictBuild = typedRegionIdleIn(type, await this.deps.evidence.buildStrategy(screenshot));
    return { screenshot, mapping, image, rect, anchored, siblings, skipped, content, strictBuild };
  }

  // The other browsers at this viewport that can take the same region, each checked as the screenshot itself is.
  private async siblingsFor(ref: ScreenshotRef, screenshot: Screenshot, mapping: ScreenshotMapping, rect: Box, type: RegionType): Promise<{ siblings: ScreenshotMapping[]; skipped: SkippedVariant[] }> {
    const candidates = await this.otherBrowsersAt(ref, screenshot, mapping);
    const build = await this.deps.api.getBuild(ref.projectId, ref.buildId);
    // On an omni project SmartUI sends a save that holds an anchored region for every variant only to variants with a baseline.
    // SmartUI fans out when the save holds any anchored region and any region for every variant (the new one always
    // is), and only when the edited screenshot has a baseline to find the other variants by; without one it writes
    // exactly the browsers the save names.
    const fansOut =
      build?.category === 'omni' && Boolean(mapping.baselineScreenshotId) && mapping.regions.some((r) => (r.raw['anchor'] as { enabled?: unknown } | undefined)?.enabled === true);
    const siblings: ScreenshotMapping[] = [];
    const skipped: SkippedVariant[] = [];
    const newId = regionId(rect, type);
    for (const sibling of candidates) {
      const hadIt = sibling.regions.some((r) => r.id === newId);
      const other = sibling.regions.find((r) => regionTypesConflict(r.type, type));
      if (other) {
        throw new InvalidInputError(
          `${sibling.browser} has ${other.type} regions on this screenshot, and SmartUI uses either ignore or select regions on a screenshot, not both.`,
          `Leave all_browsers out, or remove those regions on ${sibling.browser} first.`,
        );
      }
      if (fansOut && !sibling.baselineScreenshotId) {
        skipped.push({ browser: sibling.browser, screenshotId: sibling.currentScreenshotId, hadIt, reason: NO_BASELINE });
        continue;
      }
      const same = sibling.regions.find((r) => r.type === type && overlapShare(r.rect, rect) >= SAME_REGION_OVERLAP);
      if (same) {
        skipped.push({ browser: sibling.browser, screenshotId: sibling.currentScreenshotId, hadIt, reason: `a ${REGION_TYPE_NAMES[type]} region already covers this place (${same.id})` });
        continue;
      }
      const image = await this.deps.evidence
        .findScreenshot({ ...ref, screenshotId: sibling.currentScreenshotId })
        .then((shot) => this.deps.evidence.imageSize(shot))
        .catch(() => null);
      if (!image) {
        skipped.push({ browser: sibling.browser, screenshotId: sibling.currentScreenshotId, hadIt, reason: 'its image could not be read' });
        continue;
      }
      if (rect.x + rect.width > image.width || rect.y + rect.height > image.height) {
        skipped.push({ browser: sibling.browser, screenshotId: sibling.currentScreenshotId, hadIt, reason: `the region falls outside its ${image.width}x${image.height} screenshot` });
        continue;
      }
      if (type === 'ignore') {
        const already = sibling.regions.filter((r) => r.type === 'ignore').reduce((sum, r) => sum + r.rect.width * r.rect.height, 0);
        if (already + rect.width * rect.height > MAX_REGION_FRACTION * image.width * image.height) {
          skipped.push({ browser: sibling.browser, screenshotId: sibling.currentScreenshotId, hadIt, reason: 'more than half of its screenshot would stop being compared' });
          continue;
        }
      }
      siblings.push(sibling);
    }
    // With an anchored region on the screenshot SmartUI picks the browsers itself: every one at this viewport that has
    // a baseline gets the region, whatever the save names. So none of those can be left out; the save is refused.
    // A browser that already holds this very region is no obstacle: SmartUI writes the same region over it.
    const cannotSkip = fansOut ? skipped.filter((s) => s.reason !== NO_BASELINE && !s.hadIt) : [];
    if (cannotSkip.length > 0) {
      throw new InvalidInputError(
        `This screenshot holds an element region, so SmartUI itself saves a region for every browser on all of them, and ${cannotSkip.map((s) => `${s.browser} cannot take it (${s.reason})`).join('; ')}.`,
        'Leave all_browsers out to save it on this browser only.',
      );
    }
    return { siblings, skipped };
  }

  // The same screenshot taken by the other browsers of this build at the same viewport.
  private async otherBrowsersAt(ref: ScreenshotRef, screenshot: Screenshot, mapping: ScreenshotMapping): Promise<ScreenshotMapping[]> {
    const all = await this.deps.api.getScreenshotMappings(ref.projectId, ref.buildId, screenshot.name);
    return all.filter((m) => m.page === null && m.resolution === mapping.resolution && m.currentScreenshotId !== mapping.currentScreenshotId && m.browser !== mapping.browser);
  }

  private async addRegionNow(
    ref: ScreenshotRef,
    target: RegionTarget,
    type: RegionType,
    options: RegionAddOptions,
  ): Promise<AddRegionResult> {
    const { screenshot, mapping, image, rect, anchored, siblings, skipped, content, strictBuild } = await this.checkedAdd(ref, target, type, options);
    // An anchored web region is saved for every browser and resolution, as the dashboard does; a pixel region for every
    // browser at this viewport when asked; on a PDF the caller picks one page or all.
    const applyToAll = screenshot.document ? options.allPages === true : anchored || siblings.length > 0;
    const record = newRegionRecord(rect, type, image, { anchored, applyToAll, floatingContent: content });
    // Off omni, SmartUI takes the scope of new regions from the save itself, not from the region: the dashboard's
    // "apply to all" sends it this way. Regions already saved keep the scope they were created with.
    const build = siblings.length > 0 ? await this.deps.api.getBuild(ref.projectId, ref.buildId) : null;
    const scopeOnSave = siblings.length > 0 && build?.category !== 'omni';
    const { regions, report, after, verified } = await this.saveAndReadBack(ref, screenshot, mapping, [...mapping.regions.filter(storedOnBuild).map((r) => r.raw), record], scopeOnSave, siblings);
    const added = regions.find((r) => r.id === record.id);
    if (!added) {
      throw new AppError(ErrorCode.Upstream, 'SmartUI accepted the region, but it is not on the screenshot now.', {
        hint: 'Another edit of this screenshot may have replaced it. Read smartui_get_screenshot_regions before adding it again.',
      });
    }
    // Read back each browser the region was sent to: only those that hold it now are reported as saved.
    const now = siblings.length > 0 ? await this.deps.api.getScreenshotMappings(ref.projectId, ref.buildId, screenshot.name).catch(() => null) : [];
    const holds = (screenshotId: string) => now?.find((n) => n.currentScreenshotId === screenshotId)?.regions.some((r) => r.id === record.id) === true;
    // A browser that was left out is read back as well: if SmartUI saved the region there anyway, the result says so.
    const landedAnyway = skipped.filter((s) => !s.hadIt && holds(s.screenshotId));
    const savedOn = now === null ? [] : [...siblings.filter((m) => holds(m.currentScreenshotId)).map((m) => m.browser), ...landedAnyway.map((s) => s.browser)];
    const notSavedOn = now === null ? [] : siblings.filter((m) => !holds(m.currentScreenshotId)).map((m) => m.browser);
    const unconfirmedOn = now === null ? siblings.map((m) => m.browser) : [];
    const leftOut = skipped.filter((s) => !landedAnyway.includes(s)).map(({ browser, reason }) => ({ browser, reason }));
    return { screenshot, regions, added, anchored, appliedTo: report.anchored, otherBrowsers: { savedOn, notSavedOn, unconfirmedOn, skipped: leftOut }, strictBuild, after, verified };
  }

  private async resolveTarget(ref: ScreenshotRef, screenshot: Screenshot, target: RegionTarget): Promise<{ rect: Box; anchored: boolean }> {
    if ('rect' in target) return { rect: target.rect, anchored: false };
    const elements = await this.deps.evidence.currentElements(screenshot);
    if (!elements) {
      throw new InvalidInputError('No page structure was captured for this screenshot, so it has no elements.', 'Give x, y, width and height instead.');
    }
    const element = elements.find((e) => e.elementId === target.elementId);
    if (!element) {
      throw new NotFoundError(`Element ${target.elementId} is not on this screenshot.`, 'Use an element from smartui_propose_regions or smartui_get_dom_changes.');
    }
    const x = Math.max(0, Math.floor(element.box.x));
    const y = Math.max(0, Math.floor(element.box.y));
    const rect = { x, y, width: Math.ceil(element.box.x + element.box.width) - x, height: Math.ceil(element.box.y + element.box.height) - y };
    return { rect, anchored: await this.anchoringSupported(ref) };
  }

  // SmartUI anchors regions to elements on omni projects only.
  private async anchoringSupported(ref: ScreenshotRef): Promise<boolean> {
    const build = await this.deps.api.getBuild(ref.projectId, ref.buildId);
    return build?.category === 'omni';
  }

  private async requireImageSize(screenshot: Screenshot): Promise<{ width: number; height: number }> {
    const image = await this.deps.evidence.imageSize(screenshot);
    if (!image) throw new AppError(ErrorCode.Upstream, `The image of screenshot ${screenshot.id} could not be read.`, { retryable: true });
    return image;
  }

  async removeRegion(ref: ScreenshotRef, regionId: string): Promise<{ screenshot: Screenshot; regions: Region[]; after: ScreenshotAfter; verified: boolean; leftOn: string[]; coveredByCode: boolean }> {
    return this.oneAtATime(ref, () => this.removeRegionNow(ref, regionId));
  }

  private async removeRegionNow(ref: ScreenshotRef, regionId: string): Promise<{ screenshot: Screenshot; regions: Region[]; after: ScreenshotAfter; verified: boolean; leftOn: string[]; coveredByCode: boolean }> {
    const { screenshot, mapping } = await this.regions(ref);
    const target = regionById(mapping, regionId);
    if (!target) {
      throw new NotFoundError(`Region ${regionId} is not on this screenshot.`, 'Use smartui_get_screenshot_regions to list region ids.');
    }
    if (!storedOnBuild(target)) {
      const from = target.raw['boxType'] === DOM_BOX ? "the test code's ignoreDOM or selectDOM snapshot options" : "the project's settings";
      throw new InvalidInputError(`Region ${regionId} comes from ${from}, not from this build, so it cannot be removed here.`, `Change it in ${from}.`);
    }
    // A region saved for every variant lives as a copy on each; removing it only here would leave the others behind.
    const raw = target.raw;
    const propagate = raw['applyToAll'] === true;
    // An anchored copy is found by SmartUI itself; a pixel copy is only reached through the other browsers named in the save.
    const anchoredCopy = (raw['anchor'] as { enabled?: unknown } | undefined)?.enabled === true;
    const siblings = propagate && !anchoredCopy && !screenshot.document ? await this.otherBrowsersAt(ref, screenshot, mapping) : [];
    const { regions, after, verified } = await this.saveAndReadBack(ref, screenshot, mapping, mapping.regions.filter((r) => r.id !== regionId && storedOnBuild(r)).map((r) => r.raw), propagate, siblings);
    // A region SmartUI adds from the test code can share the id of a stored copy; only the stored one was removed.
    if (regions.some((r) => r.id === regionId && storedOnBuild(r))) {
      throw new AppError(ErrorCode.Upstream, 'SmartUI accepted the removal, but the region is still on the screenshot.', { hint: 'Read smartui_get_screenshot_regions before trying again.' });
    }
    const coveredByCode = regions.some((r) => r.id === regionId && !storedOnBuild(r));
    const now = siblings.length > 0 ? await this.deps.api.getScreenshotMappings(ref.projectId, ref.buildId, screenshot.name).catch(() => null) : [];
    const leftOn = (now ?? []).filter((m) => siblings.some((s) => s.currentScreenshotId === m.currentScreenshotId) && m.regions.some((r) => r.id === regionId)).map((m) => m.browser);
    return { screenshot, regions, after, verified, leftOn, coveredByCode };
  }

  // Whether removing this region also removes its copies on the other browsers, viewports or pages.
  async reachOfRegion(ref: ScreenshotRef, regionId: string): Promise<{ screenshot: Screenshot; everywhere: boolean; sameViewportOnly: boolean; resolution: string }> {
    const { screenshot, mapping } = await this.regions(ref);
    const raw = regionById(mapping, regionId)?.raw ?? {};
    const everywhere = raw['applyToAll'] === true;
    // A pixel region saved for every browser reaches only the browsers at its own viewport; an anchored one every viewport.
    const sameViewportOnly = everywhere && !screenshot.document && (raw['anchor'] as { enabled?: unknown } | undefined)?.enabled !== true;
    return { screenshot, everywhere, sameViewportOnly, resolution: mapping.resolution };
  }

  async aiDiff(ref: ScreenshotRef, compute: boolean): Promise<{ screenshot: Screenshot; state: 'ready' | 'processing' | 'none'; diff: AIDiff | null }> {
    const screenshot = await this.deps.evidence.findScreenshot(ref);
    const mapping = await this.mappingFor(ref, screenshot);
    const location = screenshotLocation(screenshot.artefacts);
    if (!mapping.baselineScreenshotId || !location?.orgPrefix || !screenshot.currentUrl) {
      throw new AppError(ErrorCode.InvalidInput, `Screenshot ${screenshot.id} has no baseline to compare with, so it has no AI diff.`);
    }
    const request = {
      orgId: Number(location.orgPrefix.replace('org-', '')),
      projectId: ref.projectId,
      buildId: ref.buildId,
      screenshotName: screenshot.name,
      baselineScreenshotId: mapping.baselineScreenshotId,
      currentScreenshotId: screenshot.id,
      currentScreenshotUrl: screenshot.currentUrl,
    };
    let result = await this.deps.api.getAIDiff({ ...request, compute });
    // Counted in time slept and never past the budget: a client gives up on a call after about a minute.
    const budget = this.deps.aiDiffWaitMs ?? WAIT.AI_DIFF_MS;
    let pause = this.deps.aiDiffPollMs ?? 5_000;
    for (let waited = 0; compute && result.state === 'processing' && waited < budget; ) {
      const nap = Math.min(pause, budget - waited);
      await this.sleep(nap);
      waited += nap;
      stopIfCancelled();
      pause = Math.min(Math.round(pause * 1.5), 15_000);
      result = await this.deps.api.getAIDiff({ ...request, compute: false });
    }
    return { screenshot, state: result.state, diff: result.state === 'ready' ? result.diff : null };
  }

  // The AI summary of a whole build. Reading never starts one: SmartUI makes a missing summary when simply asked
  // for it, which spends credits, so it is only asked once the status says one is stored.
  async aiBuildSummary(projectId: string, buildId: string, generate: boolean): Promise<AIBuildSummaryResult> {
    const build = requireFound(await this.deps.api.getBuild(projectId, buildId), `Build ${buildId} was not found in project ${projectId}.`);
    let status = await this.deps.api.getAISummaryStatus(projectId, buildId);
    const usable = (s: AISummaryStatus) => s.stored && s.status !== AI_SUMMARY_RUNNING;
    if (generate && !usable(status) && status.status !== AI_SUMMARY_RUNNING) {
      const started = await this.deps.api.getAISummary(projectId, buildId, true);
      // SmartUI answers with the summary at once when there was nothing to analyse.
      if (started.state === 'ready') return { build, state: 'ready', status: await this.deps.api.getAISummaryStatus(projectId, buildId), summary: started.summary };
      status = { ...status, status: AI_SUMMARY_RUNNING };
    }
    if (generate) {
      const budget = this.deps.aiDiffWaitMs ?? WAIT.AI_DIFF_MS;
      let pause = this.deps.aiDiffPollMs ?? 5_000;
      for (let waited = 0; status.status === AI_SUMMARY_RUNNING && waited < budget; ) {
        const nap = Math.min(pause, budget - waited);
        await this.sleep(nap);
        waited += nap;
        stopIfCancelled();
        pause = Math.min(Math.round(pause * 1.5), 15_000);
        status = await this.deps.api.getAISummaryStatus(projectId, buildId);
      }
    }
    if (status.status === AI_SUMMARY_RUNNING) return { build, state: 'processing', status, summary: null };
    if (!usable(status)) return { build, state: 'none', status, summary: null };
    const result = await this.deps.api.getAISummary(projectId, buildId, false);
    return result.state === 'ready' ? { build, state: 'ready', status, summary: result.summary } : { build, state: 'processing', status, summary: null };
  }

  // Everything about a build's AI summary in one read: the summary, what rules hid in it, and the project's rules.
  async aiSummaryView(projectId: string, buildId: string): Promise<AISummaryView> {
    const result = await this.aiBuildSummary(projectId, buildId, false);
    const [hidden, rules] = await Promise.all([
      result.summary && (result.summary.hiddenChanges ?? 0) > 0 ? this.deps.api.getAIHiddenChanges(projectId, buildId) : Promise.resolve([]),
      // The rules are extra: a failure to list them must not cost the summary.
      this.deps.api.listAIIgnoreRules(projectId).catch(() => null),
    ]);
    return { ...result, hidden, rules };
  }

  // The AI changes of one screenshot, each with the change_id an action takes. Only for a screenshot the stored
  // summary knows: SmartUI analyses a missing one again when asked for it, which spends credits.
  async aiScreenshotChanges(ref: ScreenshotRef): Promise<{ screenshot: Screenshot; changes: AIScreenshotChange[] | null; why: string | null }> {
    const screenshot = await this.deps.evidence.findScreenshot(ref);
    const view = await this.aiSummaryView(ref.projectId, ref.buildId);
    if (view.state !== 'ready' || !view.summary) return { screenshot, changes: null, why: 'the build has no stored AI summary' };
    const known =
      Object.values(view.summary.categories).some((changes) => changes.some((c) => c.screenshots.some((s) => s.id === screenshot.id))) ||
      view.hidden.some((rule) => rule.changes.some((c) => c.screenshotId === screenshot.id));
    if (!known) return { screenshot, changes: null, why: 'the AI summary has no changes on this screenshot' };
    const mapping = await this.mappingFor(ref, screenshot);
    if (!mapping.baselineScreenshotId) return { screenshot, changes: null, why: 'the screenshot has no baseline' };
    const changes = await this.deps.api.getAIScreenshotChanges(ref.projectId, ref.buildId, screenshot.id, mapping.baselineScreenshotId);
    return { screenshot, changes, why: changes ? null : 'SmartUI has no stored result for this screenshot' };
  }

  // The group an action names, from the stored summary; SmartUI acts on the screenshots stored with it.
  async aiGroup(projectId: string, buildId: string, groupId: string): Promise<{ build: Build; category: string; group: AISummaryChange }> {
    const view = await this.aiBuildSummary(projectId, buildId, false);
    for (const [category, changes] of Object.entries(view.summary?.categories ?? {})) {
      const group = changes.find((c) => c.groupId === groupId);
      if (group) return { build: view.build, category, group };
    }
    throw new NotFoundError(
      view.state === 'ready' ? `The AI summary of build ${buildId} has no group ${groupId}.` : `Build ${buildId} has no stored AI summary, so it has no groups.`,
      'Read the groups and their ai.group_id with smartui_get_review_next.',
    );
  }

  // Before an AI group approve or reject: the group's screenshots that already have another decision. SmartUI's group
  // action changes every screenshot of the group, so these would be overturned; the caller says so or refuses.
  // decided is every member with a decision of its own (approved, moved, rejected): SmartUI's undo of the group action
  // returns all of them to changes found, even those whose decision the action agreed with. An unknown status is no decision.
  async aiGroupDecision(
    projectId: string,
    buildId: string,
    groupId: string,
    decision: 'approve' | 'reject',
  ): Promise<{ build: Build; group: AISummaryChange; overturned: Screenshot[]; decided: Screenshot[] }> {
    const { build, group } = await this.aiGroup(projectId, buildId, groupId);
    const members = new Set(group.screenshots.map((s) => s.id));
    const { screenshots } = await this.deps.api.getBuildScreenshots(projectId, buildId, undefined, { fresh: true });
    const decided = screenshots.filter((s) => members.has(s.id) && DECIDED_STATUSES.has(s.status));
    const agrees = decision === 'approve' ? APPROVED_STATUSES : REJECTED_STATUSES;
    return { build, group, overturned: decided.filter((s) => !agrees.has(s.status)), decided };
  }

  // Screenshots of an AI group action of this process that had a decision before it, by action id, so an undo can say
  // what they were: SmartUI's undo returns every screenshot of the action to changes found, whatever it was before.
  private readonly overturnedBy = new Map<string, Screenshot[]>();

  rememberDecidedBefore(actionId: string, decided: Screenshot[]): void {
    if (actionId && decided.length > 0) this.overturnedBy.set(actionId, decided);
  }

  decidedBeforeAction(actionId: string): Screenshot[] {
    return this.overturnedBy.get(actionId) ?? [];
  }

  // What an earlier action was, for undoing it: found on the group or the single change it was made on.
  async aiActionOf(projectId: string, buildId: string, actionId: string): Promise<{ build: Build; what: string } | null> {
    const view = await this.aiBuildSummary(projectId, buildId, false);
    for (const changes of Object.values(view.summary?.categories ?? {})) {
      for (const group of changes) {
        if (group.actionId === actionId) return { build: view.build, what: `the ${group.action || 'action'} of group "${group.title}"` };
        if (group.ignoredChanges.some((c) => c.actionId === actionId)) return { build: view.build, what: `the ignore of one change in group "${group.title}"` };
      }
    }
    return null;
  }

  private async mappingFor(ref: ScreenshotRef, screenshot: Screenshot): Promise<ScreenshotMapping> {
    const mappings = await this.deps.api.getScreenshotMappings(ref.projectId, ref.buildId, screenshot.document?.name ?? screenshot.name);
    const mapping = mappings.find((m) => m.currentScreenshotId === screenshot.id);
    if (!mapping) throw new NotFoundError(`SmartUI has no comparison details for screenshot ${screenshot.id}.`);
    return mapping;
  }

  private async saveAndReadBack(
    ref: ScreenshotRef,
    screenshot: Screenshot,
    mapping: ScreenshotMapping,
    regions: Record<string, unknown>[],
    propagateDeletions = false,
    otherBrowsers: ScreenshotMapping[] = [],
  ): Promise<{ regions: Region[]; report: RegionSaveReport; after: ScreenshotAfter; verified: boolean }> {
    const build = requireFound(await this.deps.api.getBuild(ref.projectId, ref.buildId), `Build ${ref.buildId} was not found.`);
    if (screenshot.document && (!mapping.documentId || !mapping.page)) {
      throw new AppError(ErrorCode.Upstream, `SmartUI returned no document details for page ${screenshot.document.page} of "${screenshot.document.name}".`);
    }
    const allPages = regions.some((r) => r['applyToAll'] === true);
    const report = await this.deps.api.saveRegions({
      projectId: ref.projectId,
      projectCategory: build.category ?? 'web',
      buildId: ref.buildId,
      screenshotName: screenshot.name,
      resolution: mapping.resolution,
      browser: mapping.browser,
      currentScreenshotId: mapping.currentScreenshotId,
      baselineScreenshotId: mapping.baselineScreenshotId,
      regions,
      propagateDeletions,
      ...(otherBrowsers.length > 0
        ? { otherBrowsers: otherBrowsers.map((m) => ({ browser: m.browser, currentScreenshotId: m.currentScreenshotId, baselineScreenshotId: m.baselineScreenshotId })) }
        : {}),
      ...(screenshot.document && mapping.documentId && mapping.page
        ? {
            document: {
              name: screenshot.document.name,
              id: mapping.documentId,
              page: mapping.page,
              totalPages: mapping.totalPages,
              allPages,
              baselineBuildId: build.baselineBuildId,
            },
          }
        : {}),
    });
    await this.deps.evidence.forgetRegions(ref.buildId, screenshot, otherBrowsers.map((m) => m.currentScreenshotId));
    // The save went through. If reading the result fails now, that is reported as "saved, not confirmed", never
    // as a failure: a failure would be answered by saving the same thing again.
    try {
      const after = await this.settle(ref, screenshot, mapping);
      const variants = await this.deps.api.getScreenshotMappings(ref.projectId, ref.buildId, screenshot.document?.name ?? screenshot.name);
      const mine = variants.find((m) => m.currentScreenshotId === screenshot.id);
      if (!mine) throw new NotFoundError(`SmartUI has no comparison details for screenshot ${screenshot.id}.`);
      // A region saved for every variant, or its removal, reaches browsers, viewports or pages the save did not name.
      if (propagateDeletions || regions.some((r) => r['applyToAll'] === true)) {
        await this.deps.evidence.forgetRegions(ref.buildId, screenshot, variants.map((m) => m.currentScreenshotId));
      }
      return { regions: mine.regions, report, after, verified: true };
    } catch {
      return {
        regions: regions.map((raw) => toRegion(raw as never)),
        report,
        after: { status: screenshot.status, mismatchPercentage: screenshot.mismatchPercentage, settled: false },
        verified: false,
      };
    }
  }

  // Saving regions makes SmartUI compare the screenshot again. A strict comparison is done when the save returns; a
  // Smart Ignore or layout one runs in the background, and until it finishes the screenshot list still shows the
  // strict pass's numbers. So the result is read from the endpoint that knows whether that comparison is running.
  private async settle(ref: ScreenshotRef, screenshot: Screenshot, mapping: ScreenshotMapping): Promise<ScreenshotAfter> {
    const source = await this.deps.evidence.diffSource(screenshot);
    const orgId = Number(screenshotLocation(screenshot.artefacts)?.orgPrefix?.replace('org-', ''));
    if (source !== 'strict' && mapping.baselineScreenshotId && orgId > 0) {
      // Each check is a request to the comparison endpoint, so they are spaced further apart as the wait goes on.
      const budget = this.deps.settleWaitMs ?? WAIT.COMPARISON_MS;
      let pause = this.deps.settlePollMs ?? 2_000;
      for (let waited = 0, attempt = 0; waited <= budget; attempt++) {
        if (attempt > 0) {
          await this.sleep(pause);
          waited += pause;
          pause = Math.min(Math.round(pause * 1.5), 8_000);
        }
        stopIfCancelled();
        const state = await this.deps.api.getComparison({
          orgId,
          projectId: ref.projectId,
          buildId: ref.buildId,
          screenshotName: screenshot.name,
          baselineScreenshotId: mapping.baselineScreenshotId,
          currentScreenshotId: screenshot.id,
          layout: source === 'layout',
        });
        if (state.state === 'ready') return { status: state.status, mismatchPercentage: state.mismatchPercentage, settled: true };
      }
    }
    const latest = (await this.deps.api.getBuildScreenshots(ref.projectId, ref.buildId, undefined, { fresh: true })).screenshots.find((s) => s.id === screenshot.id) ?? screenshot;
    return { status: latest.status, mismatchPercentage: latest.mismatchPercentage, settled: source === 'strict' };
  }

  // Reads can trail a write by a moment, so one more read is made before calling an update failed.
  private async readBack(projectId: string, buildId: string, ids: readonly string[], expected: ScreenshotStatus[]): Promise<Screenshot[]> {
    let after: Screenshot[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await this.sleep(1_500);
      after = (await this.deps.api.getBuildScreenshots(projectId, buildId, undefined, { fresh: true })).screenshots.filter((s) => ids.includes(s.id));
      if (after.every((s) => expected.includes(s.status))) break;
    }
    return after;
  }
}

function overlapShare(a: Box, b: Box): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (width <= 0 || height <= 0) return 0;
  const shared = width * height;
  return shared / (a.width * a.height + b.width * b.height - shared);
}
