import type { Box } from './types.js';

// The region types SmartUI stores, as the dashboard names them: ignore skips everything inside, select compares only
// inside, ignoreColors skips colour-only changes inside, layout compares only structure inside (PDF pages), and
// floating lets the content boxes inside it move within it.
export const REGION_TYPES = ['ignore', 'select', 'ignoreColors', 'layout', 'floating'] as const;
export type RegionType = (typeof REGION_TYPES)[number];

// The tool's name for each type, used in every message the user or agent reads.
export const REGION_TYPE_NAMES: Record<RegionType, string> = { ignore: 'ignore', select: 'select', ignoreColors: 'ignore_colors', layout: 'layout', floating: 'floating' };

// SmartUI applies these types only in Smart Ignore comparisons; a strict (pixel by pixel) comparison uses plain
// ignore and select regions alone.
export const SMART_IGNORE_ONLY_TYPES: readonly RegionType[] = ['ignoreColors', 'layout', 'floating'];

// Whether a region of this type changes nothing in a build with this stored strategy. SmartUI runs Smart Ignore only
// for the strategy "smart-ignore"; any other value, or none, is compared pixel by pixel. Unknown (undefined): say nothing.
export function typedRegionIdleIn(type: RegionType, strategy: string | null | undefined): boolean {
  return SMART_IGNORE_ONLY_TYPES.includes(type) && strategy !== undefined && strategy !== 'smart-ignore';
}

// The dashboard offers layout regions only on screenshots taken with their page structure. These test types have
// none: Storybook, Figma, single API uploads, real devices, Espresso, XCUI and the app SDKs. An unknown type counts
// as having it, as in the dashboard.
const NO_PAGE_STRUCTURE = ['core-smartui-package', 'storybook', 'storybook-dom', 'storybook-static', 'figma-web-sdk', 'figma-app-sdk', 'v2-upload'];
const NO_PAGE_STRUCTURE_PATTERNS = [/^real-device/, /espresso/, /xcui/, /app-sdk$/];
export function layoutRegionsOffered(testType: string | null | undefined): boolean {
  if (!testType) return true;
  if (NO_PAGE_STRUCTURE.includes(testType)) return false;
  return !NO_PAGE_STRUCTURE_PATTERNS.some((re) => re.test(testType));
}

// Only plain ignore and select contradict each other; the other types sit beside either.
export function regionTypesConflict(a: RegionType, b: RegionType): boolean {
  return (a === 'ignore' && b === 'select') || (a === 'select' && b === 'ignore');
}

export interface Region {
  id: string;
  rect: Box;
  type: RegionType;
  // For a floating region: the content boxes that may move inside it.
  floating?: Box[];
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
  // How the screenshot was taken (such as smartui-cli, storybook, real-device-app); null when SmartUI does not say.
  testType?: string | null;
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
  const inner = Array.isArray(raw['floatingRegions']) ? (raw['floatingRegions'] as Box[]).filter((b) => b && typeof b.x === 'number') : [];
  const known = (REGION_TYPES as readonly string[]).includes(raw.type ?? '') ? (raw.type as RegionType) : null;
  // An untyped region is an ignore region, unless it holds floating content.
  const type: RegionType = known ?? (inner.length > 0 ? 'floating' : 'ignore');
  const rect = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
  const stored = typeof raw['id'] === 'string' && REGION_ID_PATTERN.test(raw['id']) ? raw['id'] : null;
  return { id: stored ?? regionId(rect, type), rect, type, floating: inner.map((b) => ({ x: b.x, y: b.y, width: b.width, height: b.height })), raw };
}

export const REGION_ID_PATTERN = /^r-(ignore|select|ignoreColors|layout|floating)-\d+-\d+-\d+x\d+$/;

// The dashboard's default distance, in pixels, SmartUI searches around the region for its element in later screenshots.
export const ANCHOR_SEARCH_AREA_PX = 50;

// The dashboard scales stored regions by the image's natural size and skips drawing them when it is missing.
// applyToAll saves the region on every variant: every browser and resolution of a page, or every page of a PDF.
export function newRegionRecord(
  rect: Box,
  type: RegionType,
  image: { width: number; height: number },
  { anchored = false, applyToAll = false, floatingContent }: { anchored?: boolean; applyToAll?: boolean; floatingContent?: Box | undefined } = {},
): Record<string, unknown> {
  const id = regionId(rect, type);
  return {
    ...rect,
    type,
    id,
    // The dashboard stores a floating region's moving content as boxes inside it, each pointing back to the region.
    ...(type === 'floating' && floatingContent ? { floatingRegions: [{ ...floatingContent, id: `${id}-content`, type: 'floatingRegion', boxType: 'dosBox', parentId: id }] } : {}),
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
