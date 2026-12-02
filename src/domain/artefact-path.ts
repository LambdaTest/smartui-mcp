// Artefact URLs look like https://<cdn>/org-<org>/<project>/<build>/<kind>/<file>; the key from "org-" on is what serve-screenshot takes.
const KEY_START = /\/(org-\d+\/.+)$/;

export function artefactKeyFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const { pathname } = new URL(url);
    return decodeURIComponent(pathname).match(KEY_START)?.[1] ?? null;
  } catch {
    return null;
  }
}

export interface BuildLocation {
  orgPrefix: string;
  projectId: string;
  buildId: string;
}

export function buildLocation(key: string): BuildLocation | null {
  const [orgPrefix, projectId, buildId] = key.split('/');
  if (!orgPrefix?.startsWith('org-') || !projectId || !buildId) return null;
  return { orgPrefix, projectId, buildId };
}

// Smart Ignore runs on every comparison and writes the diff boxes here, keyed by the current screenshot id.
export function diffBoxesKey(location: BuildLocation, screenshotId: string): string {
  return `${location.orgPrefix}/${location.projectId}/${location.buildId}/diffs/${screenshotId}.json`;
}

export function comparisonIdFromKey(key: string | null): string | null {
  return key?.match(/\/compared-screenshots\/([^/]+)\.png$/)?.[1] ?? null;
}
