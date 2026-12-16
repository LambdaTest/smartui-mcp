import type { ArtefactRead } from '../artefacts/artefact-store.js';
import { API_PATH, HTTP, PROJECT_LIST, REUSE } from '../constants/index.js';
import type { z } from 'zod/v4';
import { ApiError, AppError, ErrorCode, InvalidInputError, NotFoundError } from '../errors.js';
import { byLastUpdate, updatedMs } from '../domain/projects.js';
import { toRegion, type AIDiff, type ScreenshotMapping } from '../domain/regions.js';
import type { Box, Build, BuildIssues, BuildScreenshots, Project, ProjectList, ScreenshotNetworkErrors, ScreenshotStatus } from '../domain/types.js';
import type { HttpClient } from '../http/http-client.js';
import { cancelledIfAborted, detached, raceCancel } from '../mcp/cancellation.js';
import { aiDiffDto, buildErrorsDto, buildIssuesDto, aiGroupActionDto, aiHiddenChangesDto, aiIgnoreRuleDto, aiIgnoreRulesDto, aiRuleDeletedDto, aiScreenshotChangesDto, aiSummaryDto, aiSummaryStatusDto, aiUndoDto, buildListDto, buildScreenshotsDto, comparisonDto, createdProjectDto, projectListDto, savedRegionsDto, testinfoDto } from './dto.js';
import { parse } from './parse.js';
import { toBuild, toProject, toScreenshot, toStatus } from './mappers.js';

export interface SmartUIApi {
  // The projects that match, most recently updated first, and whether that is all of them.
  listProjects(search?: string): Promise<ProjectList>;
  // Asks SmartUI now, never from a held answer, whether it accepts the credentials; throws as any other call would.
  verifyAccess(): Promise<void>;
  getLatestBuild(projectId: string): Promise<Build | null>;
  getBuild(projectId: string, buildId: string): Promise<Build | null>;
  // Whether the project has GDPR compliance on, which decides the dashboard it is shown in; null when it cannot be read.
  projectGdpr(projectId: string): Promise<boolean | null>;
  // screenshotName narrows the answer to that name's variants, which keeps the response small on a large build.
  // SmartUI reads every screenshot row of the build to answer this, so an answer is reused for a short while.
  // fresh asks again: for anything that shows or acts on a status, which can change at any moment.
  getBuildScreenshots(projectId: string, buildId: string, screenshotName?: string, options?: { fresh?: boolean }): Promise<BuildScreenshots>;
  // Builds of a project, newest created first.
  listBuilds(projectId: string, limit: number, offset: number): Promise<Build[]>;
  // One page of a project's builds, newest created first, with how many there are in all. search narrows them to
  // builds whose name, number, branch or commit contains it, and total then counts those.
  findBuilds(projectId: string, page: { limit: number; offset: number; search?: string | undefined }): Promise<BuildPage>;
  // An artefact (image or JSON) by its key. knownVersion is the version of a copy the caller already holds, or null:
  // "unchanged" means that copy is still what SmartUI stores, and "missing" that the file does not exist.
  readArtefact(key: string, knownVersion: string | null): Promise<ArtefactRead>;
  getScreenshotMappings(projectId: string, buildId: string, screenshotName: string): Promise<ScreenshotMapping[]>;
  // Every screenshot name of the build and the names taken in layout mode. Layout mode is set per screenshot, and a
  // build reports the layout strategy only when all of its screenshots are in it.
  // complete is false when the build has more names than were read; the answer is then not a whole picture.
  getLayoutModeNames(projectId: string, buildId: string): Promise<{ names: string[]; layout: string[]; complete: boolean }>;
  saveRegions(request: SaveRegionsRequest): Promise<RegionSaveReport>;
  updateScreenshots(request: ScreenshotUpdate): Promise<string>;
  getAIDiff(request: AIDiffRequest): Promise<AIDiffResult>;
  // The resources that failed to load while each page of the build was captured, by screenshot name.
  getBuildNetworkErrors(buildId: string): Promise<ScreenshotNetworkErrors[]>;
  // The errors and warnings recorded for a build's run, grouped into issues, at most limit of them; the counts cover every issue of the build.
  getBuildIssues(buildId: string, limit: number): Promise<BuildIssues>;
  // Whether a build has an AI summary and what its making is doing. Starts nothing and spends nothing.
  getAISummaryStatus(projectId: string, buildId: string): Promise<AISummaryStatus>;
  // The AI summary of a build. With generate, SmartUI starts making one when none is stored, which spends credits.
  getAISummary(projectId: string, buildId: string, generate: boolean): Promise<AISummaryResult>;
  // The changes ignore rules hid in this build's summary, one entry per rule.
  getAIHiddenChanges(projectId: string, buildId: string): Promise<AIHiddenByRule[]>;
  // One screenshot's AI changes with the ids the summary knows them by; null when none are stored. SmartUI queues a
  // missing result again when asked this, which spends credits, so ask only for a screenshot the summary lists.
  getAIScreenshotChanges(projectId: string, buildId: string, screenshotId: string, baselineScreenshotId: string): Promise<AIScreenshotChange[] | null>;
  listAIIgnoreRules(projectId: string): Promise<AIIgnoreRule[]>;
  getAIIgnoreRule(projectId: string, ruleId: string): Promise<AIIgnoreRule | null>;
  aiGroupAction(request: { projectId: string; buildId: string; groupId: string; action: 'approve' | 'reject' | 'ignore' }): Promise<AIGroupActionResult>;
  aiIgnoreChange(projectId: string, buildId: string, changeId: string): Promise<AIIgnoreRule>;
  aiUndoAction(projectId: string, actionId: string): Promise<{ reverted: string[]; skipped: string[] }>;
  // With a build id, the changes the rule hid in that build are shown again.
  deleteAIIgnoreRule(projectId: string, ruleId: string, buildId: string): Promise<{ unhidden: number }>;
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
  // Other browsers of this screenshot at the same viewport: the save also reaches them, for a region saved for every browser.
  otherBrowsers?: { browser: string; currentScreenshotId: string; baselineScreenshotId: string | null }[];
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

export interface AISummaryStatus {
  // SmartUI's own word: generated, regenerated, partial-generated, inprogress, not-generated, failed,
  // insufficient-credits, credit-limit-reached, or empty when the build was never analysed.
  status: string;
  reason: string | null;
  stored: boolean;
  pendingScreenshots: number;
  screenshots: number | null;
  changes: number | null;
  likelyBugs: number | null;
  changesByCategory: Record<string, number>;
}

export interface AISummaryChange {
  groupId: string;
  title: string;
  description: string;
  changeType: string;
  elementType: string;
  likelyBug: boolean;
  bugSignals: string[];
  // approve, reject or ignore when the group was acted on as a whole; empty when not. actionId undoes it.
  action: string;
  actionId: string;
  // Single changes of the group that were ignored one by one.
  ignoredChanges: { changeId: string; actionId: string }[];
  likelyBugs: { changeId: string; title: string }[];
  screenshotCount: number;
  screenshots: { id: string; name: string; browser: string | null; viewport: string | null; boxes: Box[] }[];
}

export interface AISummary {
  text: string;
  riskScore: number | null;
  riskBand: string | null;
  classifiedScreenshots: number | null;
  likelyBugScreenshots: number | null;
  totalScreenshots: number | null;
  hiddenChanges: number | null;
  creditsUsed: number | null;
  categories: Record<string, AISummaryChange[]>;
}

export type AISummaryResult = { state: 'ready'; summary: AISummary } | { state: 'processing' };

export interface AIHiddenByRule {
  ruleId: string;
  scope: string;
  title: string;
  changes: { changeId: string; screenshotId: string; screenshotName: string; title: string }[];
}

// A rule that hides matching changes from the AI summary of later builds. It does not change how screenshots are compared.
export interface AIIgnoreRule {
  ruleId: string;
  scope: string;
  title: string;
  category: string;
  changeType: string;
  elementType: string;
  screenshotNames: string[];
  browser: string | null;
  viewport: string | null;
  buildId: string;
  createdBy: string | null;
  createdAt: string | null;
  status: string;
  actionId: string | null;
}

export interface AIScreenshotChange {
  changeId: string;
  title: string;
  description: string;
  category: string;
  elementType: string;
  likelyBug: boolean;
  box: Box | null;
  hiddenByRule: string | null;
  // "ignored" when this one change was ignored; actionId undoes it.
  action: string;
  actionId: string;
}

export interface AIGroupActionResult {
  actionId: string;
  screenshotIds: string[];
  ruleId: string | null;
  // False when SmartUI was still applying it when it answered.
  finished: boolean;
}

export interface CreateProjectRequest {
  name: string;
  category: 'web' | 'app';
  // Left out, SmartUI picks its default for the kind of project.
  baselineStrategy?: BaselineStrategy | undefined;
}

export const BASELINE_STRATEGIES = ['single_baseline', 'git_branching'] as const;
export type BaselineStrategy = (typeof BASELINE_STRATEGIES)[number];

export interface BuildPage {
  builds: Build[];
  total: number;
}

export interface CreatedProject {
  id: string;
  name: string;
  category: string | null;
  platform: string | null;
  baselineStrategy: string | null;
}

export class DesSmartUIApi implements SmartUIApi {
  constructor(
    private readonly http: HttpClient,
    private readonly now: () => number = Date.now,
  ) {}

  private readonly lists = new Map<string, { at: number; value: Promise<BuildScreenshots> }>();
  private readonly projectLists = new Map<string, { at: number; value: Promise<ProjectList> }>();
  private readonly layoutModes = new Map<string, { at: number; value: Promise<{ names: string[]; layout: string[]; complete: boolean }> }>();
  // Set when the project is created and never changed, so it is kept for the life of the process.
  private readonly gdpr = new Map<string, boolean>();
  // Lookups under way, shared by every caller, and the time each project's flag last could not be read.
  private readonly gdprLookups = new Map<string, Promise<boolean | null>>();
  private readonly gdprUnknownAt = new Map<string, number>();

  // The project list is slow on a large account, and paging through it asks for the same list each time.
  // A project search for a name no project has: the smallest request that needs valid credentials and SmartUI access.
  async verifyAccess(): Promise<void> {
    const raw = await this.http.json('POST', API_PATH.PROJECTS, { body: { Keyword: 'smartui-mcp-setup-check' } });
    parse(projectListDto, raw, API_PATH.PROJECTS);
  }

  listProjects(search?: string): Promise<ProjectList> {
    const aborted = cancelledIfAborted<ProjectList>();
    if (aborted) return aborted;
    const key = search ?? '';
    const known = this.projectLists.get(key);
    if (known && this.now() - known.at < REUSE.PROJECT_LIST_MS) return raceCancel(known.value);
    // Shared by every caller for this key, so run it detached from any one call's signal and race each caller against its own.
    const value = detached(() => this.readProjectPages(search));
    const entry = { at: this.now(), value };
    this.projectLists.set(key, entry);
    // Callers waiting now share an incomplete list, but the next call reads it again instead of reusing it.
    const forget = () => {
      if (this.projectLists.get(key) === entry) this.projectLists.delete(key);
    };
    value.then((list) => list.complete || forget(), forget);
    return raceCancel(value);
  }

  // Sorted by DES, not here: it sends at most one page, and only its own sort decides which projects are on it.
  // Each page costs DES a latest-build lookup per project, but the full view is kept: latest_build_status needs it.
  // Only the first page failing fails the list; a later one that fails, or the cap or time budget, leaves it incomplete.
  private async readProjectPages(search: string | undefined): Promise<ProjectList> {
    const deadline = this.now() + PROJECT_LIST.BUDGET_MS;
    const projects = new Map<string, Project>();
    const keep = (rows: Project[]) => {
      for (const project of rows) {
        const held = projects.get(project.id);
        if (!held || updatedMs(project) > updatedMs(held)) projects.set(project.id, project);
      }
    };
    const first = await this.readProjectPage(search, 0, HTTP.TIMEOUT_MS);
    keep(first.projects);
    // On a failed count DES answers with the page length instead, so a full first page counted at exactly one page
    // says nothing about what is behind it.
    const counted = first.projects.length >= PROJECT_LIST.PAGE_SIZE && first.counted === PROJECT_LIST.PAGE_SIZE ? null : first.counted;
    let read = first.projects.length;
    let pages = 1;
    let complete = true;
    const more = (rows: number) => rows >= PROJECT_LIST.PAGE_SIZE && !(counted !== null && counted > PROJECT_LIST.PAGE_SIZE && read >= counted);
    let lastRows = first.projects.length;
    while (more(lastRows)) {
      const left = deadline - this.now();
      if (pages >= PROJECT_LIST.MAX_PAGES || left <= 0) {
        complete = false;
        break;
      }
      const page = await this.readProjectPage(search, read, Math.min(HTTP.TIMEOUT_MS, left)).catch(() => null);
      if (!page) {
        complete = false;
        break;
      }
      keep(page.projects);
      read += page.projects.length;
      lastRows = page.projects.length;
      pages += 1;
    }
    // A project updated or created during the walk moves to the top after the first page was read, and the rest
    // shift down a place; reading the first page again finds it, and the shifted ones are merged by id.
    if (pages > 1) {
      const left = deadline - this.now();
      const again = left > 0 ? await this.readProjectPage(search, 0, Math.min(HTTP.TIMEOUT_MS, left)).catch(() => null) : null;
      if (again) keep(again.projects);
      else complete = false;
    }
    return { projects: byLastUpdate([...projects.values()]), complete, totalInAccount: counted };
  }

  private async readProjectPage(search: string | undefined, offset: number, timeoutMs: number): Promise<{ projects: Project[]; counted: number | null }> {
    const body = { ...(search ? { Keyword: search } : {}), sortByLastUpdated: 'desc', limit: PROJECT_LIST.PAGE_SIZE, offset };
    const dto = parse(projectListDto, await this.http.json('POST', API_PATH.PROJECTS, { body, timeoutMs }), API_PATH.PROJECTS);
    return { projects: (dto.data ?? []).map(toProject), counted: dto.actualProjects ?? null };
  }

  // DES's latestBuild=true means most recently updated and drops the number and date; the list is newest-created first.
  async getLatestBuild(projectId: string): Promise<Build | null> {
    const raw = await this.explained(projectId, null, () => this.http.json('GET', API_PATH.BUILDS, { query: { projectId, limit: 1 } }));
    const dto = this.builds(projectId, raw);
    const first = dto.data?.[0];
    return first ? toBuild(first) : null;
  }

  async getBuild(projectId: string, buildId: string): Promise<Build | null> {
    const raw = await this.explained(projectId, buildId, () => this.http.json('GET', API_PATH.BUILDS, { query: { projectId, buildId } }));
    const builds = this.builds(projectId, raw).data ?? [];
    // DES finds a build by id alone and returns it whatever project was asked for, so the project is checked here.
    // A build that names no project is refused too: it cannot be shown to belong to this one.
    const match = builds.find((b) => b.buildId === buildId && b.projectId === projectId);
    return match ? toBuild(match) : null;
  }

  async listBuilds(projectId: string, limit: number, offset: number): Promise<Build[]> {
    return (await this.findBuilds(projectId, { limit, offset })).builds;
  }

  async findBuilds(projectId: string, page: { limit: number; offset: number; search?: string | undefined }): Promise<BuildPage> {
    // The build list takes its keyword in base64.
    const search = page.search ? { base64Query: { keyword: Buffer.from(page.search).toString('base64') } } : {};
    const raw = await this.explained(projectId, null, () => this.http.json('GET', API_PATH.BUILDS, { query: { projectId, limit: page.limit, offset: page.offset }, ...search }));
    const dto = this.builds(projectId, raw);
    const builds = (dto.data ?? []).map(toBuild);
    const total = (page.search ? dto.filteredTotalBuilds : dto.total) ?? 0;
    // A count that lags behind the list is corrected by the builds in hand, never by a page past the end.
    return { builds, total: builds.length > 0 ? Math.max(total, page.offset + builds.length) : total };
  }

  projectGdpr(projectId: string): Promise<boolean | null> {
    const known = this.gdpr.get(projectId);
    if (known !== undefined) return Promise.resolve(known);
    const aborted = cancelledIfAborted<boolean | null>();
    if (aborted) return aborted;
    const unknownAt = this.gdprUnknownAt.get(projectId);
    if (unknownAt !== undefined && this.now() - unknownAt < REUSE.UNKNOWN_GDPR_MS) return Promise.resolve(null);
    let lookup = this.gdprLookups.get(projectId);
    if (!lookup) {
      // Shared by every caller, so run it detached from any one call's signal and race each caller against its own.
      lookup = detached(async () => {
        try {
          this.builds(projectId, await this.http.json('GET', API_PATH.BUILDS, { query: { projectId, limit: 1 } }));
        } catch {
          // Without the flag there are no links; the tool itself goes on.
        }
        const flag = this.gdpr.get(projectId) ?? null;
        if (flag === null) this.gdprUnknownAt.set(projectId, this.now());
        return flag;
      }).finally(() => this.gdprLookups.delete(projectId));
      this.gdprLookups.set(projectId, lookup);
    }
    return raceCancel(lookup);
  }

  // Every build response also names its project, so the project's GDPR flag is noted from it on the way.
  private builds(projectId: string, raw: unknown) {
    const dto = parse(buildListDto, raw, API_PATH.BUILDS);
    const flag = dto.project?.gdprCompliance;
    if (typeof flag === 'boolean') this.gdpr.set(projectId, flag);
    return dto;
  }

  getBuildScreenshots(projectId: string, buildId: string, screenshotName?: string, options: { fresh?: boolean } = {}): Promise<BuildScreenshots> {
    // A call already cancelled before it reached here starts nothing of its own.
    const aborted = cancelledIfAborted<BuildScreenshots>();
    if (aborted) return aborted;
    const key = `${projectId}|${buildId}|${screenshotName ?? ''}`;
    const known = this.lists.get(key);
    if (!options.fresh && known && this.now() - known.at < REUSE.SCREENSHOT_LIST_MS) return raceCancel(known.value);
    // The fetch is shared by every caller for this key, so it is run detached from any one call's signal; each caller
    // then races it against its own cancellation, so cancelling one call does not fail the fetch for the others.
    const value = detached(() => this.fetchBuildScreenshots(projectId, buildId, screenshotName));
    this.lists.set(key, { at: this.now(), value });
    value.catch(() => this.lists.delete(key));
    return raceCancel(value);
  }

  // A change to a build makes every list of it out of date.
  private forgetLists(buildId: string): void {
    for (const key of this.lists.keys()) if (key.split('|')[1] === buildId) this.lists.delete(key);
  }

  private async fetchBuildScreenshots(projectId: string, buildId: string, screenshotName?: string): Promise<BuildScreenshots> {
    const query = { project_id: projectId, build_id: buildId, ...(screenshotName ? { screenshot_name: screenshotName } : {}) };
    let raw: unknown;
    try {
      raw = await this.http.json('GET', API_PATH.SCREENSHOTS, { query });
    } catch (error) {
      // SmartUI answers "not found" both for a wrong id and for a build that simply has nothing to list. Asked for
      // one name, that means the build has no screenshot of that name. Otherwise the ids are checked, and a build
      // that does exist is an empty list, not a missing build.
      if (!isUnknownId(error)) throw error;
      if (screenshotName) return { build: { id: buildId, name: '', type: null }, screenshots: [] };
      const wrong = await this.whichIdIsWrong(projectId, buildId);
      if (wrong) throw wrong;
      return { build: { id: buildId, name: '', type: null }, screenshots: [] };
    }
    const dto = parse(buildScreenshotsDto, raw, API_PATH.SCREENSHOTS);
    const listedAt = this.now();
    return {
      build: {
        id: dto.build?.build_id ?? buildId,
        name: dto.build?.name ?? '',
        type: dto.build?.build_type ?? null,
        category: dto.project?.projectCategory || null,
      },
      screenshots: (dto.screenshots ?? []).map((row) => toScreenshot(row, dto.build?.build_type ?? null, listedAt)),
    };
  }

  // SmartUI answers a wrong project or build id with a bare 400 or 404. The caller is an agent that has to fix its
  // own call, so the answer says which id is wrong and, when a project name was sent as the id, what the id is.
  private async explained<T>(projectId: string, buildId: string | null, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!isUnknownId(error)) throw error;
      throw (await this.whichIdIsWrong(projectId, buildId)) ?? error;
    }
  }

  // Which of the two ids is wrong, or null when both exist. The cheap questions come first: the project list is the
  // slowest call there is, so it is asked only once the project id has turned out not to be one.
  private async whichIdIsWrong(projectId: string, buildId: string | null): Promise<AppError | null> {
    let builds: { buildId: string; projectId?: string | null | undefined }[];
    try {
      const raw = await this.http.json('GET', API_PATH.BUILDS, { query: buildId ? { projectId, buildId } : { projectId, limit: 1 } });
      builds = parse(buildListDto, raw, API_PATH.BUILDS).data ?? [];
    } catch (error) {
      if (!(error instanceof ApiError && (error.status === 404 || error.status === 400))) return null;
      const named = await this.listProjects(projectId).then((list) => list.projects.find((project) => project.name === projectId)).catch(() => undefined);
      if (named) return new InvalidInputError(`"${projectId}" is a project name, not a project_id.`, `Call again with project_id "${named.id}".`);
      return new NotFoundError(`Project "${projectId}" was not found.`, 'Find the project_id with smartui_list_projects.');
    }
    if (buildId === null || builds.some((b) => b.buildId === buildId && b.projectId === projectId)) return null;
    return new NotFoundError(
      `Build "${buildId}" was not found in this project.`,
      'Call smartui_get_build without build_id for the latest build and use the build_id it returns. Ids are read from tool results, never guessed.',
    );
  }

  // SmartUI writes a new file to the same key when a screenshot is uploaded again or moved to the baseline, so a
  // kept copy is checked against the stored file's version instead of being trusted.
  async readArtefact(key: string, knownVersion: string | null): Promise<ArtefactRead> {
    let location: string;
    try {
      location = await this.http.redirectLocation(API_PATH.ARTEFACT, { path: Buffer.from(key).toString('base64url') });
    } catch (error) {
      if (error instanceof ApiError && error.code === ErrorCode.NotFound) return { status: 'missing' };
      throw error;
    }
    try {
      const download = await this.http.downloadIfChanged(location, knownVersion);
      return download ? { status: 'fresh', bytes: download.bytes, version: download.version } : { status: 'unchanged' };
    } catch (error) {
      // A signed link to a missing object answers 403 or 404 from S3.
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return { status: 'missing' };
      throw error;
    }
  }

  getLayoutModeNames(projectId: string, buildId: string): Promise<{ names: string[]; layout: string[]; complete: boolean }> {
    const aborted = cancelledIfAborted<{ names: string[]; layout: string[]; complete: boolean }>();
    if (aborted) return aborted;
    const key = `${projectId}|${buildId}`;
    const known = this.layoutModes.get(key);
    if (known && this.now() - known.at < REUSE.EVIDENCE_CACHE_MS) return raceCancel(known.value);
    // Shared by every caller, so run it detached from any one call's signal and race each caller against its own.
    // One request: SmartUI does the whole build's work for every page it serves, so pages would multiply the cost.
    const value = detached(async () => {
      const raw = await this.http.json('GET', API_PATH.TESTINFO, { query: { projectId, buildId, offset: 0, limit: LAYOUT_MODE_MAX_NAMES } });
      const dto = parse(testinfoDto, raw, API_PATH.TESTINFO);
      const data = dto.data;
      const names: string[] = [];
      const layout: string[] = [];
      for (const shot of data?.Screenshots ?? []) {
        const name = shot.screenshotname ?? '';
        if (!name || names.includes(name)) continue;
        names.push(name);
        if (parseIgnoreTypes(shot.ignoreType).includes('layout')) layout.push(name);
      }
      return { names, layout, complete: typeof dto.total !== 'number' || names.length >= dto.total };
    });
    this.layoutModes.set(key, { at: this.now(), value });
    value.catch(() => this.layoutModes.delete(key));
    return raceCancel(value);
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
          testType: mapping.tobeComparedScreenshotData?.testType || null,
          baselineScreenshotId: mapping.baselineScreenshotData?.screenshotId || null,
          regions: (mapping.tobeComparedScreenshotData?.rectangles ?? []).map((r) => toRegion(r as never)),
        });
      }
    }
    return mappings;
  }

  // The endpoint stores the full list it receives for that screenshot, so callers always send every region to keep.
  async saveRegions(request: SaveRegionsRequest): Promise<RegionSaveReport> {
    this.forgetLists(request.buildId);
    const report = (raw: unknown): RegionSaveReport => {
      const summary = parse(savedRegionsDto, raw, API_PATH.REGIONS, { write: true })?.anchorSummary;
      return { anchored: summary ? { applied: summary.applied, total: summary.total, message: summary.message ?? '' } : null };
    };
    const pair = { tobeComparedScreenshotId: request.currentScreenshotId, baselineScreenshotId: request.baselineScreenshotId ?? '' };
    if (request.document) {
      const { document } = request;
      const allPages = document.allPages || request.propagateDeletions;
      const raw = await this.http.json('POST', API_PATH.REGIONS, {
        write: true,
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
      write: true,
      body: {
        projectId: request.projectId,
        projectCategory: request.projectCategory,
        buildId: request.buildId,
        screenshotName: request.screenshotName,
        resolution: request.resolution,
        rectangles: request.regions,
        tobeComparedScreenshotids: [
          { configuration: request.browser, ...pair, isActive: true },
          ...(request.otherBrowsers ?? []).map((other) => ({
            configuration: other.browser,
            tobeComparedScreenshotId: other.currentScreenshotId,
            baselineScreenshotId: other.baselineScreenshotId ?? '',
            isActive: false,
          })),
        ],
        applyToAllPages: request.propagateDeletions,
      },
    });
    return report(raw);
  }

  async updateScreenshots(request: ScreenshotUpdate): Promise<string> {
    this.forgetLists(request.buildId);
    const approving = request.activity.startsWith('approve');
    const raw = await this.http.json<{ message?: string } | undefined>('PUT', API_PATH.SCREENSHOT_STATUS, {
      write: true,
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
        write: request.compute === true,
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
        changes: (dto.elements ?? []).map((e, index) => {
          const box = boxes.get(e.boxId ?? '');
          return {
            changeId: `${request.currentScreenshotId}:${index}`,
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
  private readonly buildErrors = new Map<string, { at: number; value: Promise<ScreenshotNetworkErrors[]> }>();

  // One answer covers every screenshot of the build, so it is reused while a build is being read screenshot by screenshot.
  getBuildNetworkErrors(buildId: string): Promise<ScreenshotNetworkErrors[]> {
    const aborted = cancelledIfAborted<ScreenshotNetworkErrors[]>();
    if (aborted) return aborted;
    const known = this.buildErrors.get(buildId);
    if (known && this.now() - known.at < REUSE.SCREENSHOT_LIST_MS) return raceCancel(known.value);
    // Shared by every caller for this build, so run it detached and race each caller against its own cancellation.
    const value = detached(() => this.http.json('GET', `${API_PATH.BUILD_ERRORS}/${encodeURIComponent(buildId)}/errors`).then((raw) =>
      (parse(buildErrorsDto, raw, API_PATH.BUILD_ERRORS).screenshots ?? []).map((shot) => ({
        screenshotName: shot.name ?? '',
        pageUrl: shot.url || null,
        errors: Object.entries(shot.browsers ?? {}).flatMap(([browser, viewports]) =>
          Object.entries(viewports ?? {}).flatMap(([viewport, errors]) =>
            (errors ?? []).map((e) => ({ status: e.statusCode ?? '', url: e.url ?? '', resourceType: e.resourceType ?? '', browser, viewport })),
          ),
        ),
      })),
    ));
    this.buildErrors.set(buildId, { at: this.now(), value });
    value.catch(() => this.buildErrors.delete(buildId));
    return raceCancel(value);
  }

  // Asked afresh every time: a running build gains issues, and a reused empty answer would read as a clean run.
  async getBuildIssues(buildId: string, limit: number): Promise<BuildIssues> {
    const raw = await this.http.json('GET', `${API_PATH.BUILD_ERRORS}/${encodeURIComponent(buildId)}/errors`, { query: { source: 'all', view: 'grouped', limit } });
    const data = parse(buildIssuesDto, raw, API_PATH.BUILD_ERRORS).data;
    return {
      total: data?.total ?? 0,
      errorCount: data?.errorCount ?? 0,
      warningCount: data?.warningCount ?? 0,
      issues: (data?.issues ?? []).map((issue) => ({
        type: issue.stage ?? '',
        severity: issue.severity ?? '',
        reason: issue.reason ?? '',
        statusCode: issue.statusCode || null,
        message: issue.message ?? '',
        trace: issue.trace || null,
        firstSeenAt: issue.firstSeenAt || null,
        screenshotCount: issue.screenshotCount ?? 0,
        occurrences: issue.occurrences ?? 0,
        screenshots: (issue.screenshots ?? []).map((shot) => ({ name: shot.screenshotName ?? '', id: shot.screenshotId || null })),
      })),
    };
  }

  async getAISummaryStatus(projectId: string, buildId: string): Promise<AISummaryStatus> {
    const raw = await this.explained(projectId, buildId, () => this.http.json('GET', API_PATH.AI_SUMMARY, { query: { projectId, buildId, metadata: true } }));
    const dto = parse(aiSummaryStatusDto, raw, API_PATH.AI_SUMMARY);
    return {
      status: dto.currentStatus ?? '',
      reason: dto.reason || null,
      stored: dto.isSummaryPresent === true,
      pendingScreenshots: dto.pendingScreenshots ?? 0,
      screenshots: dto.screenshotCount ?? null,
      changes: dto.totalChanges ?? null,
      likelyBugs: dto.totalBugs ?? null,
      changesByCategory: dto.classificationCount ?? {},
    };
  }

  async getAISummary(projectId: string, buildId: string, generate: boolean): Promise<AISummaryResult> {
    let raw: unknown;
    try {
      raw = await this.explained(projectId, buildId, () =>
        this.http.json('GET', API_PATH.AI_SUMMARY, { write: generate, query: { projectId, buildId, summary: true, ...(generate ? { generate: true } : {}) } }),
      );
    } catch (error) {
      // SmartUI words these for the person: out of credits, at the credit limit, or Visual AI not enabled.
      throw refusal(error, [400], 'SmartUI could not make the AI summary') ?? error;
    }
    const dto = parse(aiSummaryDto, raw, API_PATH.AI_SUMMARY);
    if (dto.status === 'processing' || dto.status === 'queued') return { state: 'processing' };
    const categories: AISummary['categories'] = {};
    for (const [category, group] of Object.entries(dto.categories ?? {})) {
      const items = group.items ?? [];
      if (items.length === 0) continue;
      categories[category] = items.map((item) => ({
        groupId: item.groupId ?? '',
        title: item.title ?? '',
        description: item.description ?? '',
        changeType: item.changeType ?? '',
        elementType: item.elementType ?? '',
        likelyBug: item.likelyBug === true,
        bugSignals: [...new Set([...(item.bugSignals ?? []), ...(item.likelyBugs ?? []).flatMap((bug) => bug.bugSignals ?? [])])],
        action: item.action ?? '',
        actionId: item.actionId ?? '',
        ignoredChanges: (item.ignoredChanges ?? []).map((c) => ({ changeId: c.changeId ?? '', actionId: c.actionId ?? '' })),
        likelyBugs: (item.likelyBugs ?? []).map((bug) => ({ changeId: bug.changeId ?? '', title: bug.title ?? '' })),
        screenshotCount: item.screenshotCount ?? item.screenshots?.length ?? 0,
        screenshots: (item.screenshots ?? []).map((shot) => ({
          id: shot.screenshotId ?? '',
          name: shot.screenshotName ?? '',
          browser: shot.browser || shot.deviceName || null,
          viewport: shot.resolution || null,
          boxes: shot.boxes ?? [],
        })),
      }));
    }
    return {
      state: 'ready',
      summary: {
        text: dto.summary ?? '',
        riskScore: dto.riskScore ?? null,
        riskBand: dto.riskBand || null,
        classifiedScreenshots: dto.classifiedScreenshots ?? null,
        likelyBugScreenshots: dto.likelyBugScreenshots ?? null,
        totalScreenshots: dto.totalScreenshots ?? null,
        hiddenChanges: dto.hiddenChanges ?? null,
        creditsUsed: dto.totalCreditsUsed ?? null,
        categories,
      },
    };
  }

  async getAIHiddenChanges(projectId: string, buildId: string): Promise<AIHiddenByRule[]> {
    const raw = await this.explained(projectId, buildId, () => this.http.json('GET', API_PATH.AI_SUMMARY, { query: { projectId, buildId, hiddenChanges: true } }));
    return (parse(aiHiddenChangesDto, raw, API_PATH.AI_SUMMARY).items ?? []).map((item) => ({
      ruleId: item.ruleId ?? '',
      scope: item.scope ?? '',
      title: item.title ?? '',
      changes: (item.changes ?? []).map((c) => ({ changeId: c.changeId ?? '', screenshotId: c.screenshotId ?? '', screenshotName: c.screenshotName ?? '', title: c.title ?? '' })),
    }));
  }

  async getAIScreenshotChanges(projectId: string, buildId: string, screenshotId: string, baselineScreenshotId: string): Promise<AIScreenshotChange[] | null> {
    let raw: unknown;
    try {
      raw = await this.http.json('GET', API_PATH.AI_SUMMARY, { query: { projectId, buildId, capturedId: screenshotId, baselineId: baselineScreenshotId } });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
    const dto = parse(aiScreenshotChangesDto, raw, API_PATH.AI_SUMMARY);
    if (dto.status === 'queued' || !dto.elements) return null;
    const boxes = new Map((dto.paintedBoxes?.currentBoxes ?? []).map((b) => [b.boxId ?? '', b]));
    return dto.elements.map((e, index) => {
      const box = boxes.get(e.boxId ?? '');
      return {
        changeId: e.changeId || `${screenshotId}:${index}`,
        title: e.title ?? '',
        description: e.description ?? '',
        category: e.category ?? '',
        elementType: e.element_type ?? '',
        likelyBug: e.likelyBug === true,
        box: box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null,
        hiddenByRule: e.hide === true ? e.hiddenByRule || 'a rule' : null,
        action: e.action ?? '',
        actionId: e.actionId ?? '',
      };
    });
  }

  async listAIIgnoreRules(projectId: string): Promise<AIIgnoreRule[]> {
    const raw = await this.explained(projectId, null, () => this.http.json('GET', API_PATH.AI_IGNORE_RULES, { query: { projectId, status: 'active' } }));
    return (parse(aiIgnoreRulesDto, raw, API_PATH.AI_IGNORE_RULES).rules ?? []).map(toIgnoreRule);
  }

  async getAIIgnoreRule(projectId: string, ruleId: string): Promise<AIIgnoreRule | null> {
    try {
      const raw = await this.http.json('GET', `${API_PATH.AI_IGNORE_RULES}/${encodeURIComponent(ruleId)}`, { query: { projectId } });
      return toIgnoreRule(parse(aiIgnoreRuleDto, raw, API_PATH.AI_IGNORE_RULES));
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  }

  async aiGroupAction(request: { projectId: string; buildId: string; groupId: string; action: 'approve' | 'reject' | 'ignore' }): Promise<AIGroupActionResult> {
    this.forgetLists(request.buildId);
    let raw: unknown;
    try {
      // SmartUI holds this call for up to 30 seconds before saying the action is still being applied.
      raw = await this.http.json('POST', API_PATH.AI_GROUP_ACTION, { write: true, timeoutMs: GROUP_ACTION_TIMEOUT_MS, body: request });
    } catch (error) {
      throw refusal(error, [400, 404, 409], 'SmartUI did not apply the action') ?? error;
    }
    const dto = parse(aiGroupActionDto, raw, API_PATH.AI_GROUP_ACTION, { write: true });
    return { actionId: dto.actionId ?? '', screenshotIds: dto.screenshots ?? [], ruleId: dto.ruleId || null, finished: dto.status !== 'processing' };
  }

  async aiIgnoreChange(projectId: string, buildId: string, changeId: string): Promise<AIIgnoreRule> {
    try {
      const raw = await this.http.json('POST', API_PATH.AI_IGNORE_RULES, { write: true, body: { projectId, buildId, scope: 'change', changeId } });
      return toIgnoreRule(parse(aiIgnoreRuleDto, raw, API_PATH.AI_IGNORE_RULES, { write: true }));
    } catch (error) {
      throw refusal(error, [400, 404, 409], 'SmartUI did not ignore the change') ?? error;
    }
  }

  async aiUndoAction(projectId: string, actionId: string): Promise<{ reverted: string[]; skipped: string[] }> {
    this.lists.clear();
    try {
      const raw = await this.http.json('POST', API_PATH.AI_GROUP_UNDO, { write: true, body: { projectId, actionId } });
      const dto = parse(aiUndoDto, raw, API_PATH.AI_GROUP_UNDO, { write: true });
      return { reverted: dto.reverted ?? [], skipped: dto.skipped ?? [] };
    } catch (error) {
      throw refusal(error, [400, 404, 409], 'SmartUI did not undo the action') ?? error;
    }
  }

  async deleteAIIgnoreRule(projectId: string, ruleId: string, buildId: string): Promise<{ unhidden: number }> {
    try {
      const raw = await this.http.json('DELETE', `${API_PATH.AI_IGNORE_RULES}/${encodeURIComponent(ruleId)}`, { write: true, query: { projectId, buildId } });
      return { unhidden: parse(aiRuleDeletedDto, raw, API_PATH.AI_IGNORE_RULES, { write: true }).unhidden ?? 0 };
    } catch (error) {
      throw refusal(error, [400, 404], 'SmartUI did not delete the rule') ?? error;
    }
  }

  async createProject(request: CreateProjectRequest): Promise<CreatedProject> {
    this.projectLists.clear();
    const raw = await this.http.json('POST', API_PATH.CREATE_PROJECT, {
      write: true,
      body: { name: request.name, projectCategory: request.category, platform: request.category, ...(request.baselineStrategy ? { baselineStrategy: request.baselineStrategy } : {}) },
    });
    const data = parse(createdProjectDto, raw, API_PATH.CREATE_PROJECT, { write: true }).data;
    return { id: data.projectId, name: data.name ?? request.name, category: data.projectCategory ?? null, platform: data.platform ?? null, baselineStrategy: data.baselineStrategy || null };
  }
}

// testinfo returns the snapshot's ignoreType option as a JSON array in a string, or an empty string.
// A build's screenshot settings are read for at most this many names; a larger build gets no comparison field.
const LAYOUT_MODE_MAX_NAMES = 1000;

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

function isUnknownId(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || (error.status === 400 && /not found|unable to find/i.test(error.message)));
}

const GROUP_ACTION_TIMEOUT_MS = 45_000;

function toIgnoreRule(dto: z.infer<typeof aiIgnoreRuleDto>): AIIgnoreRule {
  return {
    ruleId: dto.ruleId ?? '',
    scope: dto.scope ?? '',
    title: dto.title ?? '',
    category: dto.category ?? '',
    changeType: dto.changeType ?? '',
    elementType: dto.elementType ?? '',
    screenshotNames: dto.screenshotNames ?? [],
    browser: dto.browser || null,
    viewport: dto.resolution || null,
    buildId: dto.buildId ?? '',
    createdBy: dto.createdByName || null,
    createdAt: dto.createTimestamp || null,
    status: dto.status ?? '',
    actionId: dto.actionId || null,
  };
}

// SmartUI's own reason for refusing (a group that already has an action, another action still running, no such
// rule), as an error the caller can act on. Nothing was changed when it answers this way.
function refusal(error: unknown, statuses: number[], what: string): AppError | null {
  if (!(error instanceof ApiError) || error.status === undefined || !statuses.includes(error.status)) return null;
  const said = /failed with status \d+: (.*)$/s.exec(error.message)?.[1]?.trim();
  const code = error.status === 404 ? ErrorCode.NotFound : ErrorCode.InvalidInput;
  return new AppError(code, said ? `${what}: ${said}` : error.message, { cause: error, quotesServer: true });
}
