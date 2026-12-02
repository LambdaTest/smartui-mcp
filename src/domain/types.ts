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
  buildCount: number | null;
  latestBuildStatus: string | null;
}

export interface Build {
  id: string;
  number: number | null;
  name: string;
  status: string | null;
  branch: string | null;
  isBaseline: boolean;
  baselineBuildId: string | null;
  partial: boolean;
  commitId: string | null;
  createdAt: string | null;
}

export const SCREENSHOT_STATUSES = ['approved', 'rejected', 'changes_found', 'under_review', 'new', 'other'] as const;
export type ScreenshotStatus = (typeof SCREENSHOT_STATUSES)[number];

export interface ArtefactPaths {
  current: string | null;
  baseline: string | null;
  diff: string | null;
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
}

export interface BuildScreenshots {
  build: Pick<Build, 'id' | 'name'>;
  screenshots: Screenshot[];
}

export interface DiffBoxes {
  baseline: Box[];
  current: Box[];
}

export interface Area {
  id: string;
  rect: Box;
  boxes: Box[];
}
