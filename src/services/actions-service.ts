import { screenshotLocation } from '../domain/artefact-path.js';
import { MAX_REGION_FRACTION, MIN_REGION_AREA_PX, proposeRegions, type RegionProposal, type SkippedProposal } from '../domain/region-proposals.js';
import { newRegionRecord, type AIDiff, type Region, type RegionType, type ScreenshotMapping } from '../domain/regions.js';
import type { Box, Build, Screenshot, ScreenshotStatus } from '../domain/types.js';
import { AppError, ErrorCode, InvalidInputError, NotFoundError } from '../errors.js';
import { requireFound, type RegionSaveReport, type SmartUIApi } from '../smartui/smartui-api.js';
import type { EvidenceService, ScreenshotRef } from './evidence-service.js';

export interface StatusTargets {
  screenshotIds?: readonly string[] | undefined;
  wholeBuild?: boolean | undefined;
  // Every page of this PDF that still waits for a decision.
  document?: string | undefined;
}

export interface StatusChangeResult {
  changed: Screenshot[];
  unchanged: Screenshot[];
  notFound: string[];
}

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
  approver: () => string;
  sleep?: (ms: number) => Promise<void>;
  aiDiffPollMs?: number;
  aiDiffWaitMs?: number;
  settlePollMs?: number;
  settleWaitMs?: number;
}

export type Decision = 'approve' | 'reject' | 'approve-move';

const OPEN_STATUSES = new Set<ScreenshotStatus>(['changes_found', 'under_review', 'new']);
const EXPECTED_STATUS: Record<Decision, ScreenshotStatus[]> = {
  approve: ['approved'],
  reject: ['rejected'],
  'approve-move': ['moved', 'approved'],
};

export class ActionsService {
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: ActionsServiceDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // A whole build is sent as its open ids, because the build-level activities also flip screenshots already decided.
  // Every id is checked against the build before the write, and statuses are read back after it, because the
  // endpoint answers 200 even for ids it ignored.
  // The screenshots a status change would touch, without changing anything.
  async statusTargets(projectId: string, buildId: string, targets: StatusTargets): Promise<{ build: Build; screenshots: Screenshot[]; notFound: string[] }> {
    if ([targets.screenshotIds?.length, targets.wholeBuild, targets.document].filter(Boolean).length !== 1) {
      throw new InvalidInputError('Give exactly one of screenshot_ids, document, or whole_build: true.');
    }
    const build = requireFound(await this.deps.api.getBuild(projectId, buildId), `Build ${buildId} was not found in project ${projectId}.`);
    const before = (await this.deps.api.getBuildScreenshots(projectId, buildId)).screenshots;
    if (targets.document && !before.some((s) => s.document?.name === targets.document)) {
      throw new NotFoundError(`Build ${buildId} has no PDF named "${targets.document}".`, 'Use smartui_list_screenshots to see the document names.');
    }
    const open = before.filter((s) => OPEN_STATUSES.has(s.status) && (!targets.document || s.document?.name === targets.document));
    const ids = targets.screenshotIds?.length ? [...new Set(targets.screenshotIds)] : open.map((s) => s.id);
    const notFound = ids.filter((id) => !before.some((s) => s.id === id));
    return { build, screenshots: before.filter((s) => ids.includes(s.id)), notFound };
  }

  async changeStatus(projectId: string, buildId: string, decision: Decision, targets: StatusTargets): Promise<StatusChangeResult> {
    const { build, screenshots, notFound } = await this.statusTargets(projectId, buildId, targets);
    const known = screenshots.map((s) => s.id);
    if (known.length === 0) {
      return { changed: [], unchanged: [], notFound };
    }
    if (decision === 'approve-move' && !build.baselineBuildId) {
      throw new AppError(ErrorCode.InvalidInput, `Build ${buildId} has no baseline build to move screenshots into.`);
    }
    await this.deps.api.updateScreenshots({
      activity: decision,
      projectId,
      buildId,
      baselineBuildId: build.baselineBuildId,
      screenshotIds: known,
      approver: this.deps.approver(),
    });
    const after = await this.readBack(projectId, buildId, known, EXPECTED_STATUS[decision]);
    return {
      changed: after.filter((s) => EXPECTED_STATUS[decision].includes(s.status)),
      unchanged: after.filter((s) => !EXPECTED_STATUS[decision].includes(s.status)),
      notFound,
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
    return { screenshot, canAnchor, ...result };
  }

  async addRegion(
    ref: ScreenshotRef,
    target: RegionTarget,
    type: RegionType,
    options: { allPages?: boolean | undefined } = {},
  ): Promise<{ screenshot: Screenshot; regions: Region[]; added: Region; anchored: boolean; appliedTo: RegionSaveReport['anchored']; after: ScreenshotAfter }> {
    const { screenshot, mapping } = await this.regions(ref);
    // SmartUI drops select regions from a screenshot that also has ignore regions, so the two are never mixed.
    const other = mapping.regions.find((r) => r.type !== type);
    if (other) {
      throw new InvalidInputError(
        `This screenshot has ${other.type} regions, and SmartUI uses either ignore or select regions on a screenshot, not both.`,
        `Remove the ${other.type} regions with smartui_edit_region (action remove) first, or add another ${other.type} region.`,
      );
    }
    const image = await this.requireImageSize(screenshot);
    const { rect, anchored } = await this.resolveTarget(ref, screenshot, target);
    if (rect.x + rect.width > image.width || rect.y + rect.height > image.height) {
      throw new InvalidInputError(`The region falls outside the ${image.width}x${image.height} screenshot.`);
    }
    if (rect.width * rect.height > MAX_REGION_FRACTION * image.width * image.height) {
      throw new InvalidInputError('The region covers more than half of the screenshot, which would hide real changes.', 'Pick a smaller element or rectangle.');
    }
    if (rect.width * rect.height < MIN_REGION_AREA_PX) {
      throw new InvalidInputError(`The region is smaller than ${MIN_REGION_AREA_PX} square pixels.`, 'Pick the element or area that actually changes.');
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
    // An anchored web region is saved for every browser and resolution, as the dashboard does; on a PDF the caller picks one page or all.
    const applyToAll = screenshot.document ? options.allPages === true : anchored;
    const record = newRegionRecord(rect, type, image, { anchored, applyToAll });
    const { regions, report, after } = await this.saveAndReadBack(ref, screenshot, mapping, [...mapping.regions.map((r) => r.raw), record]);
    const added = regions.find((r) => r.id === record.id);
    if (!added) throw new AppError(ErrorCode.Upstream, 'SmartUI accepted the region but did not store it.', { retryable: true });
    return { screenshot, regions, added, anchored, appliedTo: report.anchored, after };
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

  async removeRegion(ref: ScreenshotRef, regionId: string): Promise<{ screenshot: Screenshot; regions: Region[]; after: ScreenshotAfter }> {
    const { screenshot, mapping } = await this.regions(ref);
    if (!mapping.regions.some((r) => r.id === regionId)) {
      throw new NotFoundError(`Region ${regionId} is not on this screenshot.`, 'Use smartui_get_screenshot_regions to list region ids.');
    }
    // A region saved for every variant lives as a copy on each; removing it only here would leave the others behind.
    const propagate = mapping.regions.find((r) => r.id === regionId)?.raw['applyToAll'] === true;
    const { regions, after } = await this.saveAndReadBack(ref, screenshot, mapping, mapping.regions.filter((r) => r.id !== regionId).map((r) => r.raw), propagate);
    if (regions.some((r) => r.id === regionId)) throw new AppError(ErrorCode.Upstream, 'SmartUI did not remove the region.', { retryable: true });
    return { screenshot, regions, after };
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
    const deadline = Date.now() + (this.deps.aiDiffWaitMs ?? 90_000);
    while (compute && result.state === 'processing' && Date.now() < deadline) {
      await this.sleep(this.deps.aiDiffPollMs ?? 5_000);
      result = await this.deps.api.getAIDiff({ ...request, compute: false });
    }
    return { screenshot, state: result.state, diff: result.state === 'ready' ? result.diff : null };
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
  ): Promise<{ regions: Region[]; report: RegionSaveReport; after: ScreenshotAfter }> {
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
    this.deps.evidence.forgetRegions(ref.buildId, screenshot);
    const after = await this.settle(ref, screenshot, mapping);
    return { regions: (await this.mappingFor(ref, screenshot)).regions, report, after };
  }

  // Saving regions makes SmartUI compare the screenshot again. A strict comparison is done when the save returns; a
  // Smart Ignore or layout one runs in the background, and until it finishes the screenshot list still shows the
  // strict pass's numbers. So the result is read from the endpoint that knows whether that comparison is running.
  private async settle(ref: ScreenshotRef, screenshot: Screenshot, mapping: ScreenshotMapping): Promise<ScreenshotAfter> {
    const source = await this.deps.evidence.diffSource(screenshot);
    const orgId = Number(screenshotLocation(screenshot.artefacts)?.orgPrefix?.replace('org-', ''));
    if (source !== 'strict' && mapping.baselineScreenshotId && orgId > 0) {
      const pollMs = this.deps.settlePollMs ?? 2_000;
      const attempts = Math.ceil((this.deps.settleWaitMs ?? 60_000) / pollMs);
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) await this.sleep(pollMs);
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
    const latest = (await this.deps.api.getBuildScreenshots(ref.projectId, ref.buildId)).screenshots.find((s) => s.id === screenshot.id) ?? screenshot;
    return { status: latest.status, mismatchPercentage: latest.mismatchPercentage, settled: source === 'strict' };
  }

  // Reads can trail a write by a moment, so one more read is made before calling an update failed.
  private async readBack(projectId: string, buildId: string, ids: readonly string[], expected: ScreenshotStatus[]): Promise<Screenshot[]> {
    let after: Screenshot[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await this.sleep(1_500);
      after = (await this.deps.api.getBuildScreenshots(projectId, buildId)).screenshots.filter((s) => ids.includes(s.id));
      if (after.every((s) => expected.includes(s.status))) break;
    }
    return after;
  }
}
