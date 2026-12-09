import type { Screenshot } from './types.js';

// Addresses in the SmartUI dashboard, so a person can check in one click what a tool reported. gdpr is the project's
// GDPR compliance flag, which decides the dashboard it is shown in; when it is not known (null) there is no link,
// rather than one into a dashboard the user may not be able to open.
export interface DashboardLinks {
  // The project's build list, narrowed to this build.
  build(at: { projectId: string; gdpr: boolean | null }, buildName: string): string | null;
  // The screenshot in the comparison viewer; null where the address is not known for that kind of project.
  screenshot(at: { projectId: string; buildId: string; category: string | null; gdpr: boolean | null }, screenshot: Pick<Screenshot, 'id' | 'name' | 'document'>): string | null;
}

export interface DashboardHosts {
  standard: string;
  eu: string;
}

// The viewer's address names the project's category, in the same form for each of these. A project of category pdf
// opens a document by an id of its own that the screenshot list does not carry, so its pages get no link.
const VIEWER_CATEGORIES: ReadonlySet<string> = new Set(['web', 'app', 'omni']);

// hosts is null for an environment whose dashboard address is not known, and then there are no links.
export function dashboardLinks(hosts: DashboardHosts | null): DashboardLinks {
  const host = (gdpr: boolean | null) => (!hosts || gdpr === null ? null : gdpr ? hosts.eu : hosts.standard);
  return {
    build({ projectId, gdpr }, buildName) {
      const baseUrl = host(gdpr);
      if (!baseUrl) return null;
      const search = buildName ? `?searchBuild=${encodeURIComponent(buildName)}` : '';
      return `${baseUrl}/builds/${encodeURIComponent(projectId)}${search}`;
    },
    screenshot(at, screenshot) {
      const baseUrl = host(at.gdpr);
      if (!baseUrl || !at.category || !VIEWER_CATEGORIES.has(at.category)) return null;
      // A page of a PDF in an omni project is opened by its document's name; ssId picks the page.
      if (screenshot.document && at.category !== 'omni') return null;
      const segment = screenshot.document ? screenshot.document.name : screenshot.name;
      if (!segment) return null;
      // Encoded once, as in the address the dashboard shows: it encodes the name twice in its own code, but its router
      // decodes the path once (decodeURI) before it reaches the address bar. A space is %20, a slash %2F, so the name
      // stays one path segment. A twice-encoded name (%2520) does not match, and the viewer opens another screenshot.
      const name = encodeURIComponent(segment);
      const query = `pageNo=1&index=0&baseline=false&ssId=${encodeURIComponent(screenshot.id)}&status=null&testStatus=All`;
      return `${baseUrl}/test/${at.category}/${encodeURIComponent(at.projectId)}/${encodeURIComponent(at.buildId)}/${name}?${query}`;
    },
  };
}
