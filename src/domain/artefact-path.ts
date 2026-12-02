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

// Same rule as the comparison service: CLI shots sit in base-screenshots/, SDK shots in the build folder itself.
export function elementsKeyForImage(imageKey: string | null): string | null {
  if (!imageKey) return null;
  const slash = imageKey.lastIndexOf('/');
  const fileName = imageKey.slice(slash + 1);
  const stem = fileName.includes('.') ? fileName.slice(0, fileName.lastIndexOf('.')) : fileName;
  const folder = imageKey.slice(0, slash);
  const buildFolder = folder.endsWith('/base-screenshots') ? folder.slice(0, -'/base-screenshots'.length) : folder;
  return stem ? `${buildFolder}/elementsData/${stem}.json` : null;
}

export function comparisonIdFromKey(key: string | null): string | null {
  return key?.match(/\/compared-screenshots\/([^/]+)\.png$/)?.[1] ?? null;
}
