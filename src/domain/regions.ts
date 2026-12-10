import type { Box } from './types.js';

export const REGION_TYPES = ['ignore', 'select'] as const;
export type RegionType = (typeof REGION_TYPES)[number];

export interface Region {
  id: string;
  rect: Box;
  type: RegionType;
  // The stored record as SmartUI returned it; saves send it back unchanged so fields this package does not model survive.
  raw: Record<string, unknown>;
}

export interface ScreenshotMapping {
  browser: string;
  resolution: string;
  // For a PDF page: its page number, and the document it belongs to in this build.
  page: number | null;
  documentId: string | null;
  totalPages: number;
  // Comparison modes set on this screenshot when it was taken, such as "layout".
  ignoreTypes: string[];
  currentScreenshotId: string;
  baselineScreenshotId: string | null;
  regions: Region[];
}

// Region records carry no reliable id, so one is derived from position, size and type; it stays stable across reads.
export function regionId(rect: Box, type: RegionType): string {
  return `r-${type}-${Math.round(rect.x)}-${Math.round(rect.y)}-${Math.round(rect.width)}x${Math.round(rect.height)}`;
}

// Anchored copies are re-fitted to each variant's element, so a region this package saved keeps the id it was given.
export function toRegion(raw: Record<string, unknown> & Box & { type?: string | null }): Region {
  const type: RegionType = raw.type === 'select' ? 'select' : 'ignore';
  const rect = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
  const stored = typeof raw['id'] === 'string' && REGION_ID_PATTERN.test(raw['id']) ? raw['id'] : null;
  return { id: stored ?? regionId(rect, type), rect, type, raw };
}

export const REGION_ID_PATTERN = /^r-(ignore|select)-\d+-\d+-\d+x\d+$/;

// The dashboard's default distance, in pixels, SmartUI searches around the region for its element in later screenshots.
export const ANCHOR_SEARCH_AREA_PX = 50;

// The dashboard scales stored regions by the image's natural size and skips drawing them when it is missing.
// applyToAll saves the region on every variant: every browser and resolution of a page, or every page of a PDF.
export function newRegionRecord(
  rect: Box,
  type: RegionType,
  image: { width: number; height: number },
  { anchored = false, applyToAll = false }: { anchored?: boolean; applyToAll?: boolean } = {},
): Record<string, unknown> {
  return {
    ...rect,
    type,
    id: regionId(rect, type),
    imgNaturalWidth: image.width,
    imgNaturalHeight: image.height,
    applyToAll,
    plotOnBaseline: false,
    ...(anchored ? { anchor: { enabled: true, searchArea: ANCHOR_SEARCH_AREA_PX } } : {}),
  };
}

export interface AIDiffChange {
  title: string;
  description: string;
  elementType: string | null;
  likelyBug: boolean;
  hidden: boolean;
  box: Box | null;
  // The id an action on this one change takes: the screenshot id and the change's place in the stored result.
  changeId: string;
}

export interface AIDiff {
  mismatchPercentage: string | null;
  changes: AIDiffChange[];
}
