import { createHash } from 'node:crypto';
import type { ArtefactRead } from '../../src/artefacts/artefact-store.js';
import type { ScreenshotMapping } from '../../src/domain/regions.js';
import { toRegion } from '../../src/domain/regions.js';
import type { Build, BuildIssues, BuildScreenshots, Project, ProjectList, Screenshot, ScreenshotNetworkErrors } from '../../src/domain/types.js';
import type {
  AIDiffRequest,
  AIDiffResult,
  AIGroupActionResult,
  AIHiddenByRule,
  AIIgnoreRule,
  AIScreenshotChange,
  AISummaryResult,
  AISummaryStatus,
  ComparisonRequest,
  BuildPage,
  ComparisonState,
  CreatedProject,
  CreateProjectRequest,
  RegionSaveReport,
  SaveRegionsRequest,
  ScreenshotUpdate,
  SmartUIApi,
} from '../../src/smartui/smartui-api.js';

export class FakeSmartUIApi implements SmartUIApi {
  projects: Project[] = [];
  builds = new Map<string, Build>();
  latest: Build | null = null;
  screenshots: BuildScreenshots = { build: { id: '', name: '' }, screenshots: [] };
  readonly artefacts = new Map<string, Buffer>();
  readonly artefactRequests: string[] = [];
  readonly artefactDownloads: string[] = [];
  mappings: ScreenshotMapping[] = [];
  // Set to answer per screenshot name; otherwise every name gets `mappings`.
  mappingsFor: ((screenshotName: string) => ScreenshotMapping[]) | null = null;
  readonly savedRegions: SaveRegionsRequest[] = [];
  // Set to make a save reach only the screenshot it names, as SmartUI does when it ignores the scope of a new region.
  dropOtherBrowsers = false;
  anchorReport: RegionSaveReport['anchored'] = null;
  readonly updates: ScreenshotUpdate[] = [];
  // Applies each update to the stored screenshots, like DES does, unless set to false to simulate a write that did not land.
  applyUpdates = true;
  // When true, approve-move stops at approved (the move to the baseline is still pending), to test that case.
  movePending = false;
  aiDiffResults: AIDiffResult[] = [];
  readonly aiDiffRequests: AIDiffRequest[] = [];
  readonly createdProjects: CreateProjectRequest[] = [];
  createdAs: string | null = null;
  defaultStrategy: string | null = 'single_baseline';

  async verifyAccess(): Promise<void> {}

  // False to simulate a project list SmartUI could only partly give; totalInAccount is then what it counted.
  projectsComplete = true;
  projectsTotal: number | null = null;
  async listProjects(search?: string): Promise<ProjectList> {
    const projects = search ? this.projects.filter((p) => p.name.toLowerCase().includes(search.toLowerCase())) : this.projects;
    return { projects, complete: this.projectsComplete, totalInAccount: this.projectsTotal };
  }

  async getLatestBuild(): Promise<Build | null> {
    return this.latest;
  }

  // The project's GDPR flag; null stands for one that could not be read.
  gdpr: boolean | null = false;
  gdprReads = 0;
  async projectGdpr(): Promise<boolean | null> {
    this.gdprReads += 1;
    return this.gdpr;
  }

  async getBuild(_projectId: string, buildId: string): Promise<Build | null> {
    return this.builds.get(buildId) ?? null;
  }

  // Screenshots of builds other than the one in `screenshots`, for tests that look across builds.
  readonly screenshotsByBuild = new Map<string, Screenshot[]>();
  // Newest first, as SmartUI lists them.
  buildList: Build[] = [];
  readonly screenshotListRequests: { buildId: string; screenshotName: string | undefined }[] = [];

  // The clock rows are stamped with, as the real client stamps each row with when it was read.
  now: () => number = Date.now;

  async getBuildScreenshots(_projectId?: string, buildId?: string, screenshotName?: string): Promise<BuildScreenshots> {
    if (buildId) this.screenshotListRequests.push({ buildId, screenshotName });
    const other = buildId ? this.screenshotsByBuild.get(buildId) : undefined;
    const listed = other ? { build: { id: buildId!, name: '' }, screenshots: other.filter((s) => !screenshotName || s.name === screenshotName) } : this.screenshots;
    const listedAt = this.now();
    return { ...listed, screenshots: listed.screenshots.map((s) => ({ ...s, listedAt })) };
  }

  async listBuilds(_projectId: string, limit: number, offset: number): Promise<Build[]> {
    return this.buildList.slice(offset, offset + limit);
  }

  readonly buildSearches: string[] = [];

  // As SmartUI does: search matches any build whose name, number, branch or commit contains the word.
  async findBuilds(_projectId: string, page: { limit: number; offset: number; search?: string | undefined }): Promise<BuildPage> {
    if (page.search) this.buildSearches.push(page.search);
    const word = page.search?.toLowerCase();
    const matching = this.buildList.filter((b) => !word || [b.name, String(b.number ?? ''), b.branch ?? '', b.commitId ?? ''].some((value) => value.toLowerCase().includes(word)));
    return { builds: matching.slice(page.offset, page.offset + page.limit), total: matching.length };
  }

  async getArtefact(key: string): Promise<Buffer | null> {
    this.artefactRequests.push(key);
    return this.artefacts.get(key) ?? null;
  }

  // As the storage behind SmartUI does: a version per content, and no bytes for a caller that already has that version.
  async readArtefact(key: string, knownVersion: string | null = null): Promise<ArtefactRead> {
    const bytes = await this.getArtefact(key);
    if (!bytes) return { status: 'missing' };
    const version = `"${createHash('sha1').update(bytes).digest('hex')}"`;
    if (knownVersion === version) return { status: 'unchanged' };
    this.artefactDownloads.push(key);
    return { status: 'fresh', bytes, version };
  }

  // null derives the layout-mode names from the mappings' ignore types; set it to state them directly.
  layoutModeNames: string[] | null = null;
  layoutModeFails = false;
  layoutModeComplete = true;
  async getLayoutModeNames(projectId: string, buildId: string): Promise<{ names: string[]; layout: string[]; complete: boolean }> {
    if (this.layoutModeFails) throw new Error('testinfo failed');
    const names = [...new Set(this.screenshots.screenshots.filter((s) => !s.document).map((s) => s.name))];
    if (this.layoutModeNames) return { names, layout: this.layoutModeNames, complete: this.layoutModeComplete };
    const layout: string[] = [];
    for (const name of names) if ((await this.getScreenshotMappings(projectId, buildId, name))[0]?.ignoreTypes.includes('layout')) layout.push(name);
    return { names, layout, complete: this.layoutModeComplete };
  }

  async getScreenshotMappings(_projectId: string, _buildId: string, screenshotName: string): Promise<ScreenshotMapping[]> {
    return this.mappingsFor ? this.mappingsFor(screenshotName) : this.mappings;
  }

  async saveRegions(request: SaveRegionsRequest): Promise<RegionSaveReport> {
    this.savedRegions.push(request);
    const mapping = this.mappings.find((m) => m.currentScreenshotId === request.currentScreenshotId);
    // As SmartUI does: only a saved-for-all region that was on the edited screenshot and is gone from the save is
    // removed from the other browsers; their other regions are never touched.
    const removed = request.propagateDeletions ? (mapping?.regions ?? []).filter((r) => r.raw['applyToAll'] === true && !request.regions.some((x) => x['id'] === r.id)).map((r) => r.id) : [];
    if (mapping) mapping.regions = request.regions.map((r) => toRegion(r as never));
    // As SmartUI does for an "apply to all" save: the regions saved for every browser are merged into the other browsers named.
    if (!this.dropOtherBrowsers) {
      for (const other of request.otherBrowsers ?? []) {
        const target = this.mappings.find((m) => m.currentScreenshotId === other.currentScreenshotId);
        if (!target) continue;
        const shared = request.regions.filter((r) => r['applyToAll'] === true).map((r) => toRegion(r as never));
        const kept = target.regions.filter((r) => !shared.some((x) => x.id === r.id) && !removed.includes(r.id));
        target.regions = [...kept, ...shared];
      }
    }
    return { anchored: this.anchorReport };
  }

  async updateScreenshots(update: ScreenshotUpdate): Promise<string> {
    this.updates.push(update);
    if (this.applyUpdates) {
      const status = update.activity === 'reject' ? 'rejected' : update.activity === 'approve-move' ? (this.movePending ? 'approved' : 'moved') : 'approved';
      for (const shot of this.screenshots.screenshots) if (update.screenshotIds.includes(shot.id)) shot.status = status;
    }
    return 'ok';
  }

  async getAIDiff(request: AIDiffRequest): Promise<AIDiffResult> {
    this.aiDiffRequests.push(request);
    return this.aiDiffResults.shift() ?? { state: 'none' };
  }

  // Answers for getAISummaryStatus, oldest first; the last one repeats.
  aiSummaryStatuses: AISummaryStatus[] = [];
  aiSummary: AISummaryResult = { state: 'processing' };
  readonly aiSummaryRequests: { generate: boolean }[] = [];
  aiSummaryStatusReads = 0;

  async getAISummaryStatus(): Promise<AISummaryStatus> {
    this.aiSummaryStatusReads += 1;
    const next = this.aiSummaryStatuses.length > 1 ? this.aiSummaryStatuses.shift()! : this.aiSummaryStatuses[0];
    return next ?? { status: '', reason: null, stored: false, pendingScreenshots: 0, screenshots: null, changes: null, likelyBugs: null, changesByCategory: {} };
  }

  async getAISummary(_projectId: string, _buildId: string, generate: boolean): Promise<AISummaryResult> {
    this.aiSummaryRequests.push({ generate });
    return generate ? { state: 'processing' } : this.aiSummary;
  }

  networkErrors: ScreenshotNetworkErrors[] = [];
  networkErrorReads = 0;

  async getBuildNetworkErrors(): Promise<ScreenshotNetworkErrors[]> {
    this.networkErrorReads += 1;
    return this.networkErrors;
  }

  buildIssues: BuildIssues = { total: 0, errorCount: 0, warningCount: 0, issues: [] };
  buildIssueReads = 0;

  async getBuildIssues(_buildId: string, limit: number): Promise<BuildIssues> {
    this.buildIssueReads += 1;
    return { ...this.buildIssues, issues: this.buildIssues.issues.slice(0, limit) };
  }

  aiHidden: AIHiddenByRule[] = [];
  aiRules: AIIgnoreRule[] = [];
  aiScreenshotChanges: AIScreenshotChange[] | null = null;
  readonly aiScreenshotChangeRequests: string[] = [];
  readonly aiActions: { kind: string; id: string }[] = [];
  aiGroupFinished = true;

  async getAIHiddenChanges(): Promise<AIHiddenByRule[]> {
    return this.aiHidden;
  }

  async getAIScreenshotChanges(_projectId: string, _buildId: string, screenshotId: string): Promise<AIScreenshotChange[] | null> {
    this.aiScreenshotChangeRequests.push(screenshotId);
    return this.aiScreenshotChanges;
  }

  async listAIIgnoreRules(): Promise<AIIgnoreRule[]> {
    return this.aiRules;
  }

  async getAIIgnoreRule(_projectId: string, ruleId: string): Promise<AIIgnoreRule | null> {
    return this.aiRules.find((rule) => rule.ruleId === ruleId) ?? null;
  }

  async aiGroupAction(request: { groupId: string; action: 'approve' | 'reject' | 'ignore' }): Promise<AIGroupActionResult> {
    this.aiActions.push({ kind: request.action, id: request.groupId });
    return { actionId: 'act-1', screenshotIds: ['ss-1', 'ss-2'], ruleId: request.action === 'ignore' ? 'rule-new' : null, finished: this.aiGroupFinished };
  }

  async aiIgnoreChange(_projectId: string, _buildId: string, changeId: string): Promise<AIIgnoreRule> {
    this.aiActions.push({ kind: 'ignore_change', id: changeId });
    return { ruleId: 'rule-change', scope: 'change', title: 'Balance changed', category: 'content', changeType: '', elementType: '', screenshotNames: ['Account'], browser: 'chrome', viewport: '1280', buildId: '', createdBy: null, createdAt: null, status: 'active', actionId: 'act-2' };
  }

  async aiUndoAction(_projectId: string, actionId: string): Promise<{ reverted: string[]; skipped: string[] }> {
    this.aiActions.push({ kind: 'undo', id: actionId });
    return { reverted: ['ss-1'], skipped: ['ss-2'] };
  }

  async deleteAIIgnoreRule(_projectId: string, ruleId: string): Promise<{ unhidden: number }> {
    this.aiActions.push({ kind: 'delete_rule', id: ruleId });
    return { unhidden: 3 };
  }

  async createProject(request: CreateProjectRequest): Promise<CreatedProject> {
    this.createdProjects.push(request);
    // An organisation on unified projects gets an omni project whatever was asked for, when createdAs says so.
    const category = this.createdAs ?? request.category;
    return { id: 'new-project', name: request.name, category, platform: category, baselineStrategy: request.baselineStrategy ?? this.defaultStrategy };
  }

  // Answers for getComparison, oldest first; "ready" with the screenshot's own status once the queue is empty.
  comparisonStates: ComparisonState[] = [];
  readonly comparisonRequests: ComparisonRequest[] = [];

  async getComparison(request: ComparisonRequest): Promise<ComparisonState> {
    this.comparisonRequests.push(request);
    const queued = this.comparisonStates.shift();
    if (queued) return queued;
    const shot = this.screenshots.screenshots.find((s) => s.id === request.currentScreenshotId);
    return { state: 'ready', status: shot?.status ?? 'other', mismatchPercentage: shot?.mismatchPercentage ?? null };
  }

  setJson(key: string, value: unknown): void {
    this.artefacts.set(key, Buffer.from(JSON.stringify(value)));
  }
}
