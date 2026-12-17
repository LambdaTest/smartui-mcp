import type { Area, Build, NetworkError, Project, Screenshot, ScreenshotStatus } from '../domain/types.js';
import type { ChangeLabel } from '../domain/classify.js';
import type { ComparisonHint } from '../domain/comparison-hints.js';
import type { MoveCause } from '../domain/move-causes.js';
import type { AreaDom, CropFile, LabelledChange } from '../services/evidence-service.js';

// Tool output uses snake_case field names, like the hosted SmartUI MCP server.

export function presentProject(project: Project) {
  return {
    project_id: project.id,
    name: project.name,
    platform: project.platform,
    project_type: project.type,
    category: project.category,
    baseline_strategy: project.baselineStrategy,
    build_count: project.buildCount,
    latest_build_status: project.latestBuildStatus,
    updated_at: project.updatedAt,
  };
}

const MAX_NETWORK_ERRORS = 20;

// Empty when the page loaded everything, so a clean screenshot's result does not grow.
export function presentNetworkErrors(errors: readonly NetworkError[]): { network_errors?: unknown[]; more_network_errors?: number } {
  if (errors.length === 0) return {};
  return {
    network_errors: errors.slice(0, MAX_NETWORK_ERRORS).map((e) => ({ status: e.status, resource_type: e.resourceType, url: e.url, browser: e.browser, viewport: e.viewport })),
    ...(errors.length > MAX_NETWORK_ERRORS ? { more_network_errors: errors.length - MAX_NETWORK_ERRORS } : {}),
  };
}

export const failedToLoad = (errors: readonly NetworkError[]) => (errors.length > 0 ? ` ${errors.length} resource(s) failed to load on this page (network_errors).` : '');

// url is the build's address in the dashboard, when it is known.
export function presentBuild(build: Build, url: string | null = null) {
  return {
    build_id: build.id,
    build_number: build.number,
    name: build.name,
    // overall_status is the verdict the dashboard shows; status only says whether processing finished.
    overall_status: build.overallStatus,
    status: build.status,
    branch: build.branch,
    is_baseline: build.isBaseline,
    baseline_build_id: build.baselineBuildId,
    partial: build.partial,
    commit_id: build.commitId,
    created_at: build.createdAt,
    comparison_strategy: build.comparisonStrategy,
    network_error_count: build.networkErrors,
    ...(url ? { dashboard_url: url } : {}),
  };
}

export function presentScreenshot(screenshot: Screenshot) {
  return {
    screenshot_id: screenshot.id,
    comparison_id: screenshot.comparisonId,
    name: screenshot.name,
    browser: screenshot.browser,
    viewport: screenshot.viewport,
    os: screenshot.os,
    status: screenshot.status,
    mismatch_percentage: screenshot.mismatchPercentage,
    ...(screenshot.document ? { document: screenshot.document.name, page: screenshot.document.page } : {}),
  };
}

export function presentArea(area: Area) {
  return { area_id: area.id, rect: area.rect, side: area.side, box_count: area.boxes.length };
}

export function presentChange(change: LabelledChange) {
  return {
    kind: change.kind,
    label: change.label,
    element: change.elementId,
    tag: change.tag,
    box: change.box,
    ...(change.before !== undefined ? { before: change.before } : {}),
    ...(change.after !== undefined ? { after: change.after } : {}),
    ...(change.dx !== undefined ? { dx: change.dx, dy: change.dy } : {}),
    ...(change.dw !== undefined ? { dw: change.dw, dh: change.dh } : {}),
    ...(change.causedBy ? { caused_by: change.causedBy.map(presentCause) } : {}),
    ...(change.styles ? { styles: change.styles } : {}),
    ...(change.descendants ? { descendants: change.descendants } : {}),
  };
}

function presentCause(cause: MoveCause) {
  return {
    kind: cause.kind,
    element: cause.elementId,
    tag: cause.tag,
    ...(cause.text ? { text: cause.text } : {}),
    ...(cause.dw !== undefined ? { dw: cause.dw, dh: cause.dh } : {}),
  };
}

export function presentAreaDom(dom: AreaDom | null) {
  if (!dom) return null;
  return { changes: dom.changes.map(presentChange), more_changes: dom.truncated, ...(dom.sameAs.length > 0 ? { explained_by_areas: dom.sameAs } : {}) };
}

export function presentCrop(crop: CropFile) {
  return { role: crop.role, file: crop.file, width: crop.width, height: crop.height, source_rect: crop.sourceRect };
}

export function countByStatus(screenshots: readonly Screenshot[]): Record<ScreenshotStatus, number> {
  const counts: Record<ScreenshotStatus, number> = { approved: 0, rejected: 0, changes_found: 0, under_review: 0, new: 0, moved: 0, other: 0 };
  for (const screenshot of screenshots) counts[screenshot.status] += 1;
  return counts;
}

// A PDF page has no browser or viewport; its variant is its page.
export function variantLabel(screenshot: Screenshot): string {
  if (screenshot.document) return `page ${screenshot.document.page}`;
  return [screenshot.browser, screenshot.viewport].filter(Boolean).join(' ') || 'default';
}

export function presentHint(hint: ComparisonHint) {
  return { kind: hint.kind, reason: hint.reason, how: hint.how };
}

export function labelsOf(byArea: ReadonlyMap<string, AreaDom | null>): ChangeLabel[] {
  return [...byArea.values()].flatMap((dom) => dom?.changes.map((c) => c.label) ?? []);
}
