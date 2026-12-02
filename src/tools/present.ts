import type { Area, Build, Project, Screenshot, ScreenshotStatus } from '../domain/types.js';

// Tool output uses snake_case field names, like the hosted SmartUI MCP server.

export function presentProject(project: Project) {
  return {
    project_id: project.id,
    name: project.name,
    platform: project.platform,
    project_type: project.type,
    category: project.category,
    build_count: project.buildCount,
    latest_build_status: project.latestBuildStatus,
  };
}

export function presentBuild(build: Build) {
  return {
    build_id: build.id,
    build_number: build.number,
    name: build.name,
    status: build.status,
    branch: build.branch,
    is_baseline: build.isBaseline,
    baseline_build_id: build.baselineBuildId,
    partial: build.partial,
    commit_id: build.commitId,
    created_at: build.createdAt,
  };
}

export function presentScreenshot(screenshot: Screenshot) {
  return {
    ss_id: screenshot.id,
    comparison_id: screenshot.comparisonId,
    name: screenshot.name,
    browser: screenshot.browser,
    viewport: screenshot.viewport,
    os: screenshot.os,
    status: screenshot.status,
    mismatch_percentage: screenshot.mismatchPercentage,
  };
}

export function presentArea(area: Area) {
  return { area_id: area.id, rect: area.rect, box_count: area.boxes.length };
}

export function countByStatus(screenshots: readonly Screenshot[]): Record<ScreenshotStatus, number> {
  const counts: Record<ScreenshotStatus, number> = { approved: 0, rejected: 0, changes_found: 0, under_review: 0, new: 0, other: 0 };
  for (const screenshot of screenshots) counts[screenshot.status] += 1;
  return counts;
}

export function variantLabel(screenshot: Screenshot): string {
  return [screenshot.browser, screenshot.viewport].filter(Boolean).join(' ') || 'default';
}
