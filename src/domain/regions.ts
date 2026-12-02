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
  currentScreenshotId: string;
  baselineScreenshotId: string | null;
  regions: Region[];
}

// Region records carry no reliable id, so one is derived from position, size and type; it stays stable across reads.
export function regionId(rect: Box, type: RegionType): string {
  return `r-${type}-${Math.round(rect.x)}-${Math.round(rect.y)}-${Math.round(rect.width)}x${Math.round(rect.height)}`;
}

export function toRegion(raw: Record<string, unknown> & Box & { type?: string | null }): Region {
  const type: RegionType = raw.type === 'select' ? 'select' : 'ignore';
  const rect = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
  return { id: regionId(rect, type), rect, type, raw };
}

// The dashboard scales stored regions by the image's natural size and skips drawing them when it is missing.
export function newRegionRecord(rect: Box, type: RegionType, image: { width: number; height: number }): Record<string, unknown> {
  return {
    ...rect,
    type,
    id: regionId(rect, type),
    imgNaturalWidth: image.width,
    imgNaturalHeight: image.height,
    applyToAll: false,
    plotOnBaseline: false,
  };
}

export interface AIDiffChange {
  title: string;
  description: string;
  elementType: string | null;
  likelyBug: boolean;
  hidden: boolean;
  box: Box | null;
}

export interface AIDiff {
  mismatchPercentage: string | null;
  changes: AIDiffChange[];
}
