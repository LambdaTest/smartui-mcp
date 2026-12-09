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
      // The viewer opens the screenshot by the name in the path; ssId picks its variant or page. Without a search, the
      // viewer loads its list again once the feature flags arrive, resets to page 1 and falls back to the first entry
      // when the name is not among the first 12 (QA, TE-39672: a 154-name build opened its first screenshot). With any
      // search it waits for the flags and loads once, as the dashboard's own link does after a search. See searchKey
      // for what the search can hold; with no usable search there is no link, rather than one to another screenshot.
      const search = searchKey(segment);
      if (search === null) return null;
      const query =
        `pageNo=1&index=0&baseline=false&ssId=${encodeURIComponent(screenshot.id)}&status=null&testStatus=All` +
        `&search=${encodeURIComponent(search)}`;
      return `${baseUrl}/test/${at.category}/${encodeURIComponent(at.projectId)}/${encodeURIComponent(at.buildId)}/${name}?${query}`;
    },
  };
}

// The search must match the name, or the list is empty and the viewer shows "No Test Found":
// - The viewer sends it base64-encoded with btoa, which cannot carry characters beyond Latin-1, and SmartUI compares the
//   decoded bytes as UTF-8, so only printable ASCII matches.
// - The base64 goes into the request unescaped and SmartUI reads a + in it as a space, fails to decode and answers 400,
//   so a search whose base64 holds a + (for example "Tabs > Active") cannot be used.
// - Both sides trim spaces and SmartUI trims % from both ends, so the search must not start or end with either.
// The longest such part of the name is used (the whole name when it qualifies), so the list stays as narrow as it can.
// A name with no printable ASCII has none, and gets no link.
export function searchKey(name: string): string | null {
  const usable = (text: string) =>
    text.length > 0 && !/^[\s%]|[\s%]$/.test(text) && !Buffer.from(text, 'latin1').toString('base64').includes('+');
  const runs = name.match(/[\x20-\x7e]+/g) ?? [];
  const longest = Math.max(0, ...runs.map((run) => run.length));
  for (let length = longest; length > 0; length--) {
    for (const run of runs) {
      for (let start = 0; start + length <= run.length; start++) {
        const part = run.slice(start, start + length);
        if (usable(part)) return part;
      }
    }
  }
  return null;
}
