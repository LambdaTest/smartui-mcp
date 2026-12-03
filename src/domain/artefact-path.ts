import type { ArtefactPaths } from './types.js';

// Artefact URLs look like https://<cdn>/org-<org>/<project>/<build>/<kind>/<file>; the key from "org-" on is what serve-screenshot takes.
const ORG_KEY = /\/(org-\d+\/.+)$/;
// PDF page images are the exception: they are stored as <project>/<build>/base-screenshots/<file>, with no org folder.
const PAGE_KEY = /^\/([A-Za-z0-9]{10,64}\/[A-Za-z0-9-]{10,64}\/.+)$/;

export function artefactKeyFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const pathname = decodeURIComponent(new URL(url).pathname);
    if (pathname.split('/').some((segment) => segment === '..' || segment === '.')) return null;
    return pathname.match(ORG_KEY)?.[1] ?? pathname.match(PAGE_KEY)?.[1] ?? null;
  } catch {
    return null;
  }
}

export interface BuildLocation {
  // Null for PDF page images, whose keys carry no org folder.
  orgPrefix: string | null;
  projectId: string;
  buildId: string;
}

export function buildLocation(key: string): BuildLocation | null {
  const segments = key.split('/');
  const orgPrefix = segments[0]?.startsWith('org-') ? segments[0] : null;
  const [projectId, buildId] = orgPrefix ? segments.slice(1) : segments;
  if (!projectId || !buildId) return null;
  return { orgPrefix, projectId, buildId };
}

// Where a screenshot's build artefacts live. A PDF page's own key has no org folder, so the org comes from its diff image.
export function screenshotLocation(artefacts: ArtefactPaths): BuildLocation | null {
  const current = artefacts.current ? buildLocation(artefacts.current) : null;
  if (!current || current.orgPrefix) return current;
  const withOrg = [artefacts.diff, artefacts.baselineDiff].map((key) => (key ? buildLocation(key) : null)).find((l) => l?.orgPrefix);
  return { ...current, orgPrefix: withOrg?.orgPrefix ?? null };
}

// Smart Ignore runs on every comparison and writes the diff boxes here, keyed by the current screenshot id.
export function diffBoxesKey(location: BuildLocation, screenshotId: string): string | null {
  if (!location.orgPrefix) return null;
  return `${location.orgPrefix}/${location.projectId}/${location.buildId}/diffs/${screenshotId}.json`;
}

// Layout comparison writes the elements it could not match here, in the same shape as the Smart Ignore boxes.
export function layoutDiffsKey(location: BuildLocation, screenshotId: string): string | null {
  if (!location.orgPrefix) return null;
  return `${location.orgPrefix}/${location.projectId}/${location.buildId}/layout-diffs/${screenshotId}.json`;
}

// The uploaded PDF is kept in its build under the document id; the .png extension is how the upload service names it.
export function sourcePdfKey(orgPrefix: string, projectId: string, buildId: string, documentId: string): string {
  return `${orgPrefix}/${projectId}/${buildId}/base-screenshots/${documentId}.png`;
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
