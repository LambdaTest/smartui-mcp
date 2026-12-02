import { buildLocation } from '../domain/artefact-path.js';
import { newRegionRecord, type AIDiff, type Region, type RegionType, type ScreenshotMapping } from '../domain/regions.js';
import type { Box, Screenshot, ScreenshotStatus } from '../domain/types.js';
import { AppError, ErrorCode, InvalidInputError, NotFoundError } from '../errors.js';
import { requireFound, type SmartUIApi } from '../smartui/smartui-api.js';
import type { EvidenceService, ScreenshotRef } from './evidence-service.js';

export interface StatusTargets {
  screenshotIds?: readonly string[] | undefined;
  wholeBuild?: boolean | undefined;
}

export interface StatusChangeResult {
  changed: Screenshot[];
  unchanged: Screenshot[];
  notFound: string[];
}

export interface ActionsServiceDeps {
  api: SmartUIApi;
  evidence: EvidenceService;
  approver: () => string;
  sleep?: (ms: number) => Promise<void>;
  aiDiffPollMs?: number;
  aiDiffWaitMs?: number;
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
  async changeStatus(projectId: string, buildId: string, decision: Decision, targets: StatusTargets): Promise<StatusChangeResult> {
    if (Boolean(targets.wholeBuild) === Boolean(targets.screenshotIds?.length)) {
      throw new InvalidInputError('Give either screenshot_ids or whole_build: true.');
    }
    const build = requireFound(await this.deps.api.getBuild(projectId, buildId), `Build ${buildId} was not found in project ${projectId}.`);
    const before = (await this.deps.api.getBuildScreenshots(projectId, buildId)).screenshots;
    const ids = targets.wholeBuild ? before.filter((s) => OPEN_STATUSES.has(s.status)).map((s) => s.id) : [...new Set(targets.screenshotIds)];
    const notFound = ids.filter((id) => !before.some((s) => s.id === id));
    const known = ids.filter((id) => !notFound.includes(id));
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

  async addRegion(ref: ScreenshotRef, rect: Box, type: RegionType): Promise<{ screenshot: Screenshot; regions: Region[]; added: Region }> {
    const { screenshot, mapping } = await this.regions(ref);
    // SmartUI drops select regions from a screenshot that also has ignore regions, so the two are never mixed.
    const other = mapping.regions.find((r) => r.type !== type);
    if (other) {
      throw new InvalidInputError(
        `This screenshot has ${other.type} regions, and SmartUI uses either ignore or select regions on a screenshot, not both.`,
        `Remove the ${other.type} regions with smartui_remove_region first, or add another ${other.type} region.`,
      );
    }
    const image = await this.deps.evidence.imageSize(screenshot);
    if (!image) throw new AppError(ErrorCode.Upstream, `The image of screenshot ${screenshot.id} could not be read.`, { retryable: true });
    if (rect.x + rect.width > image.width || rect.y + rect.height > image.height) {
      throw new InvalidInputError(`The region falls outside the ${image.width}x${image.height} screenshot.`);
    }
    const record = newRegionRecord(rect, type, image);
    const regions = await this.saveAndReadBack(ref, screenshot, mapping, [...mapping.regions.map((r) => r.raw), record]);
    const added = regions.find((r) => r.id === record.id);
    if (!added) throw new AppError(ErrorCode.Upstream, 'SmartUI accepted the region but did not store it.', { retryable: true });
    return { screenshot, regions, added };
  }

  async removeRegion(ref: ScreenshotRef, regionId: string): Promise<{ screenshot: Screenshot; regions: Region[] }> {
    const { screenshot, mapping } = await this.regions(ref);
    if (!mapping.regions.some((r) => r.id === regionId)) {
      throw new NotFoundError(`Region ${regionId} is not on this screenshot.`, 'Use smartui_get_screenshot_regions to list region ids.');
    }
    const regions = await this.saveAndReadBack(ref, screenshot, mapping, mapping.regions.filter((r) => r.id !== regionId).map((r) => r.raw));
    if (regions.some((r) => r.id === regionId)) throw new AppError(ErrorCode.Upstream, 'SmartUI did not remove the region.', { retryable: true });
    return { screenshot, regions };
  }

  async aiDiff(ref: ScreenshotRef, compute: boolean): Promise<{ screenshot: Screenshot; state: 'ready' | 'processing' | 'none'; diff: AIDiff | null }> {
    const screenshot = await this.deps.evidence.findScreenshot(ref);
    const mapping = await this.mappingFor(ref, screenshot);
    const location = screenshot.artefacts.current ? buildLocation(screenshot.artefacts.current) : null;
    if (!mapping.baselineScreenshotId || !location || !screenshot.currentUrl) {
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
    const mappings = await this.deps.api.getScreenshotMappings(ref.projectId, ref.buildId, screenshot.name);
    const mapping = mappings.find((m) => m.currentScreenshotId === screenshot.id);
    if (!mapping) throw new NotFoundError(`SmartUI has no comparison details for screenshot ${screenshot.id}.`);
    return mapping;
  }

  private async saveAndReadBack(ref: ScreenshotRef, screenshot: Screenshot, mapping: ScreenshotMapping, regions: Record<string, unknown>[]): Promise<Region[]> {
    const build = requireFound(await this.deps.api.getBuild(ref.projectId, ref.buildId), `Build ${ref.buildId} was not found.`);
    await this.deps.api.saveRegions({
      projectId: ref.projectId,
      projectCategory: build.category ?? 'web',
      buildId: ref.buildId,
      screenshotName: screenshot.name,
      resolution: mapping.resolution,
      browser: mapping.browser,
      currentScreenshotId: mapping.currentScreenshotId,
      baselineScreenshotId: mapping.baselineScreenshotId,
      regions,
    });
    return (await this.mappingFor(ref, screenshot)).regions;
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
