export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Project {
  id: string;
  name: string;
  platform: string | null;
  type: string | null;
  category: string | null;
  // single_baseline or git_branching: what later builds are compared against. Set when the project is created.
  baselineStrategy: string | null;
  buildCount: number | null;
  latestBuildStatus: string | null;
  // When a build last started or the project was last changed, as SmartUI's "last updated"; null when not known.
  updatedAt: string | null;
}

export interface ProjectList {
  // Most recently updated first.
  projects: Project[];
  // False when the list stopped early (page cap, time budget or a page that failed), so a project can be missing.
  complete: boolean;
  // How many projects match in the account, as SmartUI counts them; null when its count cannot be trusted.
  totalInAccount: number | null;
}

export interface Build {
  id: string;
  number: number | null;
  name: string;
  // Whether SmartUI finished processing the build (completed, running), not whether it passed.
  status: string | null;
  // The build's verdict as the dashboard shows it: approved, pending-approval, partially-rejected, rejected, error, ...
  overallStatus: string | null;
  branch: string | null;
  isBaseline: boolean;
  baselineBuildId: string | null;
  partial: boolean;
  commitId: string | null;
  createdAt: string | null;
  // Project category of the build (web, omni, pdf...), which some write endpoints need.
  category: string | null;
  // p2p (strict pixel comparison) or smart-ignore; it decides which comparison set each screenshot's status.
  comparisonStrategy: string | null;
  // Resources (stylesheets, images, fonts, scripts) that failed to load while the build's pages were captured.
  networkErrors: number;
}

// One resource a page asked for and did not get, as SmartUI recorded it when capturing the screenshot.
export interface NetworkError {
  status: string;
  url: string;
  resourceType: string;
  browser: string;
  viewport: string;
}

export interface ScreenshotNetworkErrors {
  screenshotName: string;
  pageUrl: string | null;
  errors: NetworkError[];
}

export interface BuildIssue {
  type: string;
  severity: string;
  reason: string;
  statusCode: string | null;
  message: string;
  trace: string | null;
  firstSeenAt: string | null;
  screenshotCount: number;
  occurrences: number;
  screenshots: { name: string; id: string | null }[];
}

// total, errorCount and warningCount count grouped issues across the whole build, not occurrences; issues holds only the page that was asked for.
export interface BuildIssues {
  total: number;
  errorCount: number;
  warningCount: number;
  issues: BuildIssue[];
}

export const SCREENSHOT_STATUSES = ['approved', 'rejected', 'changes_found', 'under_review', 'new', 'moved', 'other'] as const;
export type ScreenshotStatus = (typeof SCREENSHOT_STATUSES)[number];

export interface ArtefactPaths {
  current: string | null;
  baseline: string | null;
  // The diff image drawn over the current screenshot, and the one drawn over the baseline when Smart Ignore made both.
  diff: string | null;
  baselineDiff: string | null;
}

export interface Screenshot {
  id: string;
  comparisonId: string | null;
  name: string;
  browser: string | null;
  viewport: string | null;
  os: string | null;
  mismatchPercentage: number | null;
  status: ScreenshotStatus;
  artefacts: ArtefactPaths;
  // Set when the screenshot is one page of an uploaded PDF.
  document: DocumentPage | null;
  // Kept only for endpoints that require it (AI diff); never returned to the agent.
  currentUrl: string | null;
  // Differs whenever SmartUI has rewritten something stored for this screenshot: a new upload under the same build
  // name, a new comparison (also after a region change), a baseline that was replaced. Files kept for one revision
  // are not trusted for another. Never returned to the agent.
  revision: string;
  // When this row was read from SmartUI: a file confirmed after that is at least as new as the row.
  listedAt: number;
}

export interface DocumentPage {
  name: string;
  page: number;
}

export interface BuildScreenshots {
  // type is the kind of build (omni, pdf, smartui-cli, ...); category is the project's (web, app, omni, pdf), as the screenshot list reports them.
  build: Pick<Build, 'id' | 'name'> & { type?: string | null; category?: string | null };
  screenshots: Screenshot[];
}

export interface DiffBoxes {
  baseline: Box[];
  current: Box[];
}

// smart_ignore: SmartUI's stored Smart Ignore boxes. strict: changed pixels found by comparing the two images here,
// for builds whose status comes from strict comparison, which Smart Ignore's shift-tolerant boxes under-report.
// layout: the elements SmartUI's layout comparison could not match, for screenshots taken in layout mode; content
// changes do not count there, so Smart Ignore's boxes would report changes the build ignores.
export type DiffSource = 'smart_ignore' | 'strict' | 'layout';

// Most areas come from the current screenshot's diff boxes; content that was only removed shows up on the baseline side alone.
export type AreaSide = 'current' | 'baseline';

export interface Area {
  id: string;
  rect: Box;
  boxes: Box[];
  side: AreaSide;
}
