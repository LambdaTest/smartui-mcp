import { artefactKeyFromUrl, comparisonIdFromKey } from '../domain/artefact-path.js';
import type { Build, DocumentPage, Project, Screenshot, ScreenshotStatus } from '../domain/types.js';
import type { BuildDto, ProjectDto, ScreenshotDto } from './dto.js';

// The project list also returns each project's token; it is deliberately not mapped so it can never reach the agent.
export function toProject(dto: ProjectDto): Project {
  return {
    id: dto.projectId,
    name: dto.name ?? '',
    platform: dto.platform ?? null,
    type: dto.projectType ?? null,
    category: dto.projectCategory ?? null,
    buildCount: dto.total ?? null,
    latestBuildStatus: dto.recentBuildStatus?.status ?? null,
  };
}

export function toBuild(dto: BuildDto): Build {
  return {
    id: dto.buildId,
    number: dto.buildNumber ?? null,
    name: dto.name ?? '',
    status: dto.status ?? null,
    branch: dto.branch ?? null,
    isBaseline: dto.baseline ?? false,
    baselineBuildId: dto.baselineBuildId ?? null,
    partial: dto.partialBuild ?? false,
    commitId: dto.commitId ?? null,
    createdAt: validTimestamp(dto.createTimestamp),
    category: dto.projectCategory ?? null,
    comparisonStrategy: dto.comparisonStrategy ?? null,
    networkErrors: (dto.discoveryErrors ?? 0) + (dto.renderingErrors ?? 0),
  };
}

export function toScreenshot(dto: ScreenshotDto, buildType: string | null = null): Screenshot {
  // Smart Ignore comparisons have no compared_image; their diff image is captured_diff.
  const diffKey = artefactKeyFromUrl(dto.compared_image) ?? artefactKeyFromUrl(dto.captured_diff);
  return {
    id: dto.captured_image_id,
    comparisonId: dto.compared_image_id || comparisonIdFromKey(diffKey),
    name: dto.screenshot_name ?? '',
    browser: dto.browser_name ?? null,
    viewport: dto.viewport ?? null,
    os: dto.os ?? null,
    mismatchPercentage: dto.mismatch_percentage ?? null,
    status: toStatus(dto.status),
    artefacts: {
      current: artefactKeyFromUrl(dto.captured_image),
      baseline: artefactKeyFromUrl(dto.baseline_image),
      diff: diffKey,
      baselineDiff: artefactKeyFromUrl(dto.baseline_diff),
    },
    document: toDocumentPage(dto.screenshot_name ?? '', dto.browser_name ?? null, buildType),
    currentUrl: dto.captured_image ?? null,
  };
}

// A PDF page is named "<document>#<page>". Legacy PDF builds hold only pages; in an omni build a page row carries its
// document name as the browser, which keeps a web screenshot that happens to end in "#3" from being read as a page.
function toDocumentPage(name: string, browser: string | null, buildType: string | null): DocumentPage | null {
  const match = name.match(/^(.+)#(\d+)$/);
  if (!match || (buildType !== 'pdf' && browser !== match[1])) return null;
  return { name: match[1]!, page: Number(match[2]) };
}

const STATUS_MAP: Record<string, ScreenshotStatus> = {
  approved: 'approved',
  rejected: 'rejected',
  'changes found': 'changes_found',
  'under screening': 'under_review',
  'under review': 'under_review',
  'new-screenshot': 'new',
  new: 'new',
  moved: 'moved',
};

export function toStatus(raw: string | null | undefined): ScreenshotStatus {
  return STATUS_MAP[(raw ?? '').trim().toLowerCase()] ?? 'other';
}

// The latest-build lookup returns Go's zero time when it has no date.
function validTimestamp(value: string | null | undefined): string | null {
  if (!value || value.startsWith('0001-01-01')) return null;
  return value;
}
