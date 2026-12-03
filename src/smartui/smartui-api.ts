import { API_PATH } from '../constants/index.js';
import { ApiError, AppError, ErrorCode, InvalidInputError, NotFoundError } from '../errors.js';
import { toRegion, type AIDiff, type ScreenshotMapping } from '../domain/regions.js';
import type { Build, BuildScreenshots, Project, ScreenshotStatus } from '../domain/types.js';
import type { HttpClient } from '../http/http-client.js';
import { aiDiffDto, buildListDto, buildScreenshotsDto, comparisonDto, createdProjectDto, projectListDto, savedRegionsDto, testinfoDto } from './dto.js';
import { parse } from './parse.js';
import { toBuild, toProject, toScreenshot, toStatus } from './mappers.js';

export interface SmartUIApi {
  listProjects(search?: string): Promise<Project[]>;
  getLatestBuild(projectId: string): Promise<Build | null>;
  getBuild(projectId: string, buildId: string): Promise<Build | null>;
  // screenshotName narrows the answer to that name's variants, which keeps the response small on a large build.
  getBuildScreenshots(projectId: string, buildId: string, screenshotName?: string): Promise<BuildScreenshots>;
  // Builds of a project, newest created first.
  listBuilds(projectId: string, limit: number, offset: number): Promise<Build[]>;
  // Raw bytes of an artefact (image or JSON) by its key; null when the file does not exist.
  getArtefact(key: string): Promise<Buffer | null>;
  getScreenshotMappings(projectId: string, buildId: string, screenshotName: string): Promise<ScreenshotMapping[]>;
  saveRegions(request: SaveRegionsRequest): Promise<RegionSaveReport>;
  updateScreenshots(request: ScreenshotUpdate): Promise<string>;
  getAIDiff(request: AIDiffRequest): Promise<AIDiffResult>;
  createProject(request: CreateProjectRequest): Promise<CreatedProject>;
  // The result of the comparison that decides a screenshot's status, or that it is still running.
  getComparison(request: ComparisonRequest): Promise<ComparisonState>;
}

export interface ComparisonRequest {
  orgId: number;
  projectId: string;
  buildId: string;
  screenshotName: string;
  baselineScreenshotId: string;
  currentScreenshotId: string;
  // True for a screenshot taken in layout mode, whose status comes from the layout comparison.
  layout: boolean;
}

export type ComparisonState = { state: 'ready'; status: ScreenshotStatus; mismatchPercentage: number | null } | { state: 'in_progress' };

export const SCREENSHOT_ACTIVITIES = ['approve', 'reject', 'approve-move'] as const;
export type ScreenshotActivity = (typeof SCREENSHOT_ACTIVITIES)[number];

export interface ScreenshotUpdate {
  activity: ScreenshotActivity;
  projectId: string;
  buildId: string;
  baselineBuildId: string | null;
  screenshotIds: string[];
  approver: string;
}

// How far an anchored region travelled: SmartUI applies it only where it finds the element again.
export interface RegionSaveReport {
  anchored: { applied: number; total: number; message: string } | null;
}

export interface SaveRegionsRequest {
  projectId: string;
  projectCategory: string;
  buildId: string;
  screenshotName: string;
  resolution: string;
  browser: string;
  currentScreenshotId: string;
  baselineScreenshotId: string | null;
  regions: Record<string, unknown>[];
  // Also removes, from every other browser and resolution, the saved-for-all regions missing from this list.
  propagateDeletions: boolean;
  // Set for a PDF page: regions are stored per document page, on this page or on every page.
  document?: { name: string; id: string; page: number; totalPages: number; allPages: boolean; baselineBuildId: string | null };
}

export interface AIDiffRequest {
  orgId: number;
  projectId: string;
  buildId: string;
  screenshotName: string;
  baselineScreenshotId: string;
  currentScreenshotId: string;
  currentScreenshotUrl: string;
  compute: boolean;
}

export type AIDiffResult = { state: 'ready'; diff: AIDiff } | { state: 'processing' } | { state: 'none' };

export interface CreateProjectRequest {
  name: string;
  category: 'web' | 'app';
}

export interface CreatedProject {
  id: string;
  name: string;
  category: string | null;
  platform: string | null;
}

export class DesSmartUIApi implements SmartUIApi {
  constructor(private readonly http: HttpClient) {}

  async listProjects(search?: string): Promise<Project[]> {
    const raw = await this.http.json('POST', API_PATH.PROJECTS, { body: search ? { Keyword: search } : {} });
    return (parse(projectListDto, raw, API_PATH.PROJECTS).data ?? []).map(toProject);
  }

  // DES's latestBuild=true means most recently updated and drops the number and date; the list is newest-created first.
  async getLatestBuild(projectId: string): Promise<Build | null> {
    const raw = await this.explained(projectId, null, () => this.http.json('GET', API_PATH.BUILDS, { query: { projectId, limit: 1 } }));
    const first = parse(buildListDto, raw, API_PATH.BUILDS).data?.[0];
    return first ? toBuild(first) : null;
  }

  async getBuild(projectId: string, buildId: string): Promise<Build | null> {
    const raw = await this.explained(projectId, buildId, () => this.http.json('GET', API_PATH.BUILDS, { query: { projectId, buildId } }));
    const builds = parse(buildListDto, raw, API_PATH.BUILDS).data ?? [];
    // DES finds a build by id alone, so the project is checked here.
    const match = builds.find((b) => b.buildId === buildId && (!b.projectId || b.projectId === projectId));
    return match ? toBuild(match) : null;
  }

  async listBuilds(projectId: string, limit: number, offset: number): Promise<Build[]> {
    const raw = await this.explained(projectId, null, () => this.http.json('GET', API_PATH.BUILDS, { query: { projectId, limit, offset } }));
    return (parse(buildListDto, raw, API_PATH.BUILDS).data ?? []).map(toBuild);
  }

  async getBuildScreenshots(projectId: string, buildId: string, screenshotName?: string): Promise<BuildScreenshots> {
    const query = { project_id: projectId, build_id: buildId, ...(screenshotName ? { screenshot_name: screenshotName } : {}) };
    const raw = await this.explained(projectId, buildId, () => this.http.json('GET', API_PATH.SCREENSHOTS, { query }));
    const dto = parse(buildScreenshotsDto, raw, API_PATH.SCREENSHOTS);
    return {
      build: { id: dto.build?.build_id ?? buildId, name: dto.build?.name ?? '' },
      screenshots: (dto.screenshots ?? []).map((row) => toScreenshot(row, dto.build?.build_type ?? null)),
    };
  }

  // SmartUI answers a wrong project or build id with a bare 400 or 404. The caller is an agent that has to fix its
  // own call, so the answer says which id is wrong and, when a project name was sent as the id, what the id is.
  private async explained<T>(projectId: string, buildId: string | null, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      const unknownId = error instanceof ApiError && (error.status === 404 || (error.status === 400 && /not found|unable to find/i.test(error.message)));
      if (!unknownId) throw error;
      throw (await this.whichIdIsWrong(projectId, buildId)) ?? error;
    }
  }

  private async whichIdIsWrong(projectId: string, buildId: string | null): Promise<AppError | null> {
    try {
      const named = (await this.listProjects(projectId)).find((project) => project.name === projectId);
      if (named) return new InvalidInputError(`"${projectId}" is a project name, not a project_id.`, `Call again with project_id "${named.id}".`);
      await this.http.json('GET', API_PATH.BUILDS, { query: { projectId, limit: 1 } });
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
        return new NotFoundError(`Project "${projectId}" was not found.`, 'Find the project_id with smartui_list_projects.');
      }
      return null;
    }
    if (buildId === null) return null;
    return new NotFoundError(
      `Build "${buildId}" was not found in this project.`,
      'Call smartui_get_build without build_id for the latest build and use the build_id it returns. Ids are read from tool results, never guessed.',
    );
  }

  async getArtefact(key: string): Promise<Buffer | null> {
    let location: string;
    try {
      location = await this.http.redirectLocation(API_PATH.ARTEFACT, { path: Buffer.from(key).toString('base64url') });
    } catch (error) {
      if (error instanceof ApiError && error.code === ErrorCode.NotFound) return null;
      throw error;
    }
    try {
      return await this.http.downloadSignedUrl(location);
    } catch (error) {
      // A signed link to a missing object answers 403 or 404 from S3.
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
  }

  async getScreenshotMappings(projectId: string, buildId: string, screenshotName: string): Promise<ScreenshotMapping[]> {
    const raw = await this.http.json('GET', API_PATH.TESTINFO, {
      query: { projectId, buildId, requiredRectangles: true, offset: 0, limit: 1 },
      base64Query: { screenshotName: Buffer.from(screenshotName).toString('base64') },
    });
    const dto = parse(testinfoDto, raw, API_PATH.TESTINFO);
    const shot = (dto.data?.Screenshots ?? []).find((s) => s.screenshotname === screenshotName);
    const mappings: ScreenshotMapping[] = [];
    const pages = (shot?.Images ?? []).flatMap((image) => image.screenshotMapping ?? []).filter((m) => m.pageno != null && m.pageno !== '').length;
    for (const image of shot?.Images ?? []) {
      for (const mapping of image.screenshotMapping ?? []) {
        const currentId = mapping.tobeComparedScreenshotData?.screenshotId;
        if (!currentId) continue;
        const page = Number(mapping.pageno);
        mappings.push({
          browser: image.browserName ?? '',
          resolution: mapping.resolution || mapping.deviceName || '',
          page: mapping.pageno != null && mapping.pageno !== '' && Number.isInteger(page) ? page : null,
          documentId: shot?.documentId || null,
          totalPages: pages,
          ignoreTypes: parseIgnoreTypes(shot?.ignoreType),
          currentScreenshotId: currentId,
          baselineScreenshotId: mapping.baselineScreenshotData?.screenshotId || null,
          regions: (mapping.tobeComparedScreenshotData?.rectangles ?? []).map((r) => toRegion(r as never)),
        });
      }
    }
    return mappings;
  }

  // The endpoint stores the full list it receives for that screenshot, so callers always send every region to keep.
  async saveRegions(request: SaveRegionsRequest): Promise<RegionSaveReport> {
    const report = (raw: unknown): RegionSaveReport => {
      const summary = parse(savedRegionsDto, raw, API_PATH.REGIONS)?.anchorSummary;
      return { anchored: summary ? { applied: summary.applied, total: summary.total, message: summary.message ?? '' } : null };
    };
    const pair = { tobeComparedScreenshotId: request.currentScreenshotId, baselineScreenshotId: request.baselineScreenshotId ?? '' };
    if (request.document) {
      const { document } = request;
      const allPages = document.allPages || request.propagateDeletions;
      const raw = await this.http.json('POST', API_PATH.REGIONS, {
        body: {
          projectId: request.projectId,
          projectCategory: request.projectCategory,
          buildId: request.buildId,
          rectangles: request.regions,
          screenshotName: document.name,
          documentName: document.name,
          documentId: document.id,
          documentPageNumber: String(document.page),
          totalPages: document.totalPages,
          applyToAllPages: allPages,
          baselineBuildId: document.baselineBuildId ?? '',
          ...(allPages ? {} : { tobeComparedScreenshotids: [{ configuration: String(document.page), ...pair }] }),
        },
      });
      return report(raw);
    }
    const raw = await this.http.json('POST', API_PATH.REGIONS, {
      body: {
        projectId: request.projectId,
        projectCategory: request.projectCategory,
        buildId: request.buildId,
        screenshotName: request.screenshotName,
        resolution: request.resolution,
        rectangles: request.regions,
        tobeComparedScreenshotids: [
          { configuration: request.browser, ...pair, isActive: true },
        ],
        applyToAllPages: request.propagateDeletions,
      },
    });
    return report(raw);
  }

  async updateScreenshots(request: ScreenshotUpdate): Promise<string> {
    const approving = request.activity.startsWith('approve');
    const raw = await this.http.json<{ message?: string } | undefined>('PUT', API_PATH.SCREENSHOT_STATUS, {
      body: {
        screenshots: request.screenshotIds,
        approveScreenshots: approving ? request.screenshotIds : [],
        smartIgnoreScreenshots: [],
        status: approving ? 'Approved' : request.activity.startsWith('reject') ? 'rejected' : '',
        approver: request.approver,
        projectId: request.projectId,
        buildId: request.buildId,
        baselineBuildId: request.baselineBuildId ?? '',
        activity: request.activity,
        gdprCompliance: false,
      },
    });
    return raw?.message ?? '';
  }

  async getAIDiff(request: AIDiffRequest): Promise<AIDiffResult> {
    let raw: unknown;
    try {
      raw = await this.http.json('POST', API_PATH.AI_DIFF, {
        body: {
          orgId: request.orgId,
          projectId: request.projectId,
          buildId: request.buildId,
          screenshotName: request.screenshotName,
          firstScreenshotId: request.baselineScreenshotId,
          secondScreenshotId: request.currentScreenshotId,
          tobeComparedScreenshotUrl: request.currentScreenshotUrl,
          computeAIDiff: request.compute,
        },
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return { state: 'none' };
      throw error;
    }
    const dto = parse(aiDiffDto, raw, API_PATH.AI_DIFF);
    if (dto.message && !dto.elements) return { state: 'processing' };
    const boxes = new Map((dto.paintedBoxes?.currentBoxes ?? []).map((b) => [b.boxId ?? '', b]));
    return {
      state: 'ready',
      diff: {
        mismatchPercentage: dto.misMatchPercentage ?? null,
        changes: (dto.elements ?? []).map((e) => {
          const box = boxes.get(e.boxId ?? '');
          return {
            title: e.title ?? '',
            description: e.description ?? '',
            elementType: e.element_type ?? null,
            likelyBug: e.likelyBug ?? false,
            hidden: e.hide ?? false,
            box: box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null,
          };
        }),
      },
    };
  }

  // The endpoint the dashboard reads a Smart Ignore or layout result from. After a region is saved SmartUI compares
  // again in the background, and until that finishes the screenshot list shows the numbers of an earlier pass.
  async getComparison(request: ComparisonRequest): Promise<ComparisonState> {
    const raw = await this.http.json('POST', API_PATH.COMPARISON, {
      body: {
        orgId: request.orgId,
        projectId: request.projectId,
        buildId: request.buildId,
        screenshotName: request.screenshotName,
        firstScreenshotId: request.baselineScreenshotId,
        secondScreenshotId: request.currentScreenshotId,
        ...(request.layout ? { isSelectiveDiffing: true } : {}),
      },
    });
    const dto = parse(comparisonDto, raw, API_PATH.COMPARISON);
    if (!dto.screenshotStatus) return { state: 'in_progress' };
    const mismatch = Number(dto.misMatchPercentage);
    return { state: 'ready', status: toStatus(dto.screenshotStatus), mismatchPercentage: dto.misMatchPercentage == null || Number.isNaN(mismatch) ? null : mismatch };
  }

  // The response echoes the creator's access key and the project token; neither is mapped.
  async createProject(request: CreateProjectRequest): Promise<CreatedProject> {
    const raw = await this.http.json('POST', API_PATH.CREATE_PROJECT, {
      body: { name: request.name, projectCategory: request.category, platform: request.category },
    });
    const data = parse(createdProjectDto, raw, API_PATH.CREATE_PROJECT).data;
    return { id: data.projectId, name: data.name ?? request.name, category: data.projectCategory ?? null, platform: data.platform ?? null };
  }
}

// testinfo returns the snapshot's ignoreType option as a JSON array in a string, or an empty string.
function parseIgnoreTypes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export function requireFound<T>(value: T | null, message: string, hint?: string): T {
  if (value === null) throw new NotFoundError(message, hint);
  return value;
}
