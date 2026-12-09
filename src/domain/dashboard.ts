import type { Screenshot } from './types.js';

// Addresses in the SmartUI dashboard, so a person can check in one click what a tool reported.
export interface DashboardLinks {
  // The project's build list, narrowed to this build.
  build(projectId: string, buildName: string): string | null;
  // The screenshot in the comparison viewer; null where the address is not known for that kind of project.
  screenshot(at: { projectId: string; buildId: string; category: string | null }, screenshot: Pick<Screenshot, 'id' | 'name' | 'document'>): string | null;
}

// The viewer's address names the project's category. These are the ones whose address has been opened in the
// dashboard and found to be the same form; a PDF page is addressed by its document instead, in a form not used here.
const VIEWER_CATEGORIES: ReadonlySet<string> = new Set(['web', 'app', 'omni']);

// baseUrl is null for an environment whose dashboard address is not known, and then there are no links.
export function dashboardLinks(baseUrl: string | null): DashboardLinks {
  return {
    build(projectId, buildName) {
      if (!baseUrl) return null;
      const search = buildName ? `?searchBuild=${encodeURIComponent(buildName)}` : '';
      return `${baseUrl}/builds/${encodeURIComponent(projectId)}${search}`;
    },
    screenshot(at, screenshot) {
      if (!baseUrl || !at.category || !VIEWER_CATEGORIES.has(at.category) || screenshot.document || !screenshot.name) return null;
      // The dashboard encodes the name twice in the path, so a name with a slash or a space still reads as one segment.
      const name = encodeURIComponent(encodeURIComponent(screenshot.name));
      const query = `pageNo=1&index=0&baseline=false&ssId=${encodeURIComponent(screenshot.id)}&status=null&testStatus=All`;
      return `${baseUrl}/test/${at.category}/${encodeURIComponent(at.projectId)}/${encodeURIComponent(at.buildId)}/${name}?${query}`;
    },
  };
}
