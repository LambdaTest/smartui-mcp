import fs from 'node:fs/promises';
import path from 'node:path';
import { EVIDENCE, PDF_TEXT_TIMEOUT_MS, REUSE } from '../constants/index.js';
import { readDiffBoxes, readElements } from '../artefacts/readers.js';
import type { ArtefactStore } from '../artefacts/artefact-store.js';
import { safeSegment } from '../artefacts/file-names.js';
import { boundingBox, toAreas } from '../domain/areas.js';
import { buildLocation, diffBoxesKey, elementsKeyForImage, layoutDiffsKey, screenshotLocation, sourcePdfKey } from '../domain/artefact-path.js';
import { labelChange, type ChangeLabel } from '../domain/classify.js';
import { comparisonHints, type ComparisonHint } from '../domain/comparison-hints.js';
import { DEFAULT_DOM_DIFF_OPTIONS, diffArea, pairElements, type ElementChange, type ElementPair } from '../domain/dom-diff.js';
import { isAncestor, type PageElement } from '../domain/elements.js';
import type { ScreenshotMapping } from '../domain/regions.js';
import { intersects, pad } from '../domain/geometry.js';
import { explainMoves, explainResizes } from '../domain/move-causes.js';
import type { Area, AreaSide, Box, Build, DiffBoxes, DiffSource, NetworkError, Screenshot } from '../domain/types.js';
import { NotFoundError } from '../errors.js';
import { cancelledIfAborted, detached, raceCancel } from '../mcp/cancellation.js';
import type { ImageCropper } from '../imaging/cropper.js';
import type { PixelDiffer } from '../imaging/pixel-diff.js';
import { pairTextElements } from '../pdf/pair-text.js';
import type { PdfTextReader } from '../pdf/pdf-text.js';
import type { SmartUIApi } from '../smartui/smartui-api.js';

export const CROP_ROLES = ['baseline', 'current', 'diff'] as const;
export type CropRole = (typeof CROP_ROLES)[number];

export interface ScreenshotRef {
  projectId: string;
  buildId: string;
  screenshotId: string;
}

export interface LabelledChange extends ElementChange {
  label: ChangeLabel;
}

export interface AreaDom {
  changes: LabelledChange[];
  truncated: number;
  // Areas whose changes also account for this one: what changed or moved there used to be here.
  sameAs: string[];
}

export interface CropFile {
  role: CropRole;
  file: string;
  width: number;
  height: number;
  sourceRect: Box;
}

export interface CropImage {
  label: string;
  png: Buffer;
}

export interface AreaEvidence {
  area: Area;
  dom: AreaDom | null;
  explained: boolean;
  crops: CropFile[] | null;
}

export interface EvidencePage {
  screenshot: Screenshot;
  domAvailable: { baseline: boolean; current: boolean };
  areas: AreaEvidence[];
  images: CropImage[];
  remainingAreaIds: string[];
  source: DiffSource;
  allAreas: Area[];
}

export interface EvidenceRequest extends ScreenshotRef {
  areaIds?: readonly string[];
  cropsForExplained?: boolean;
}

export interface EvidenceBudget {
  textChars: number;
  images: number;
}

export interface EvidenceServiceDeps {
  api: SmartUIApi;
  artefacts: ArtefactStore;
  cropper: ImageCropper;
  differ: PixelDiffer;
  pdfText: PdfTextReader;
  cropDir: string;
  budget?: Partial<EvidenceBudget>;
}

// The build-level strategy SmartUI stores for strict pixel comparison.
const STRICT_STRATEGY = 'p2p';
const LAYOUT_MODE = 'layout';
// Layout comparison ignores what an element says and how it is styled; only its presence, place and size count.
const CONTENT_KINDS = new Set(['text', 'style', 'state']);

export class EvidenceService {
  private readonly budget: EvidenceBudget;
  private readonly builds = new Map<string, { at: number; value: Promise<Build | null> }>();
  private readonly strictBoxes = new Map<string, { at: number; value: Promise<DiffBoxes | null> }>();
  private readonly mappings = new Map<string, { at: number; value: Promise<ScreenshotMapping[]> }>();

  constructor(private readonly deps: EvidenceServiceDeps) {
    this.budget = { textChars: EVIDENCE.TEXT_BUDGET_CHARS, images: EVIDENCE.IMAGE_BUDGET, ...deps.budget };
  }

  async findScreenshot(ref: ScreenshotRef): Promise<Screenshot> {
    const { screenshots } = await this.deps.api.getBuildScreenshots(ref.projectId, ref.buildId);
    const screenshot = screenshots.find((s) => s.id === ref.screenshotId);
    if (!screenshot) {
      throw new NotFoundError(`Screenshot ${ref.screenshotId} is not in build ${ref.buildId}.`, 'Use smartui_list_screenshots to find the screenshot_id.');
    }
    return screenshot;
  }

  async diffBoxes(screenshot: Screenshot): Promise<DiffBoxes | null> {
    const location = screenshotLocation(screenshot.artefacts);
    const key = location ? diffBoxesKey(location, screenshot.id) : null;
    return key ? readDiffBoxes(this.deps.artefacts, key, screenshot) : null;
  }

  async areas(screenshot: Screenshot): Promise<{ boxes: DiffBoxes | null; areas: Area[]; source: DiffSource }> {
    const source = await this.diffSource(screenshot);
    const stored = source === 'layout' ? await this.layoutDiffBoxes(screenshot) : source === 'strict' ? await this.strictDiffBoxes(screenshot) : await this.diffBoxes(screenshot);
    const { ignore, select } = await this.savedRegions(screenshot);
    // Clip a box to the saved regions: with any select region keep only the part inside one; drop a box fully inside an ignore region.
    const clip = (box: Box): Box | null => {
      let kept: Box = box;
      if (select.length > 0) {
        const region = select.find((r) => intersects(r, kept));
        if (!region) return null;
        kept = intersection(region, kept);
      }
      return ignore.some((r) => contains(r, kept)) ? null : kept;
    };
    const clipAll = (list: readonly Box[]): Box[] => list.map(clip).filter((b): b is Box => b !== null);
    const boxes = stored ? { current: clipAll(stored.current), baseline: clipAll(stored.baseline) } : null;
    // Number areas from the full set so an id stays put when a region is saved, then clip each area's boxes and drop only the empty ones.
    const areas = toAreas(stored?.current ?? [], stored?.baseline ?? [])
      .map((area) => {
        const kept = clipAll(area.boxes);
        return kept.length > 0 ? { ...area, boxes: kept, rect: boundingBox(kept) } : null;
      })
      .filter((a): a is Area => a !== null);
    return { boxes, areas, source };
  }

  // What this service remembers between calls, dropped when the user clears the local files: the files themselves
  // are gone then, and an answer worked out from them should not outlive them.
  forgetAll(): void {
    this.builds.clear();
    this.strictBoxes.clear();
    this.mappings.clear();
  }

  // Regions change the comparison, so what was read for a screenshot name is dropped when its regions are saved. The
  // server also recomputes the screenshot's diff boxes, so the cached copies of those artefacts are invalidated too.
  // alsoIds names the other variants of the same screenshot (browsers, viewports or pages) the save reached:
  // SmartUI compares those again too, so what is held for them is dropped as well.
  async forgetRegions(buildId: string, screenshot: Screenshot, alsoIds: readonly string[] = []): Promise<void> {
    this.mappings.delete(`${buildId}|${screenshot.document?.name ?? screenshot.name}`);
    const ids = [...new Set([screenshot.id, ...alsoIds])];
    for (const key of this.strictBoxes.keys()) if (ids.some((id) => key.startsWith(`${id}|`))) this.strictBoxes.delete(key);
    const location = screenshotLocation(screenshot.artefacts);
    const invalidate = this.deps.artefacts.invalidate?.bind(this.deps.artefacts);
    if (location && invalidate) {
      const keys = ids.flatMap((id) => [diffBoxesKey(location, id), layoutDiffsKey(location, id)]).filter((key): key is string => key !== null);
      await Promise.all(keys.map((key) => invalidate(key)));
    }
  }

  private async savedRegions(screenshot: Screenshot): Promise<{ ignore: Box[]; select: Box[] }> {
    const location = screenshotLocation(screenshot.artefacts);
    if (!location) return { ignore: [], select: [] };
    const mappings = await this.mappingsOf(location.projectId, location.buildId, screenshot.document?.name ?? screenshot.name);
    const regions = mappings.find((m) => m.currentScreenshotId === screenshot.id)?.regions ?? [];
    return {
      ignore: regions.filter((r) => r.type === 'ignore').map((r) => r.rect),
      select: regions.filter((r) => r.type === 'select').map((r) => r.rect),
    };
  }

  private mappingsOf(projectId: string, buildId: string, name: string): Promise<ScreenshotMapping[]> {
    const aborted = cancelledIfAborted<ScreenshotMapping[]>();
    if (aborted) return aborted;
    const key = `${buildId}|${name}`;
    const known = this.mappings.get(key);
    if (known && Date.now() - known.at < REUSE.EVIDENCE_CACHE_MS) return raceCancel(known.value);
    // Shared between callers, so detach it from any one call's signal and race each caller against its own cancellation.
    const value = detached(() => this.deps.api.getScreenshotMappings(projectId, buildId, name));
    this.mappings.set(key, { at: Date.now(), value });
    value.catch(() => this.mappings.delete(key));
    return raceCancel(value);
  }

  // The build's comparison strategy as SmartUI stores it (null when none is stored), or undefined when it cannot be read.
  async buildStrategy(screenshot: Screenshot): Promise<string | null | undefined> {
    const location = screenshotLocation(screenshot.artefacts);
    if (!location) return undefined;
    try {
      return await this.strategyOf(location.projectId, location.buildId);
    } catch {
      return undefined;
    }
  }

  // Layout mode is set per screenshot when it is taken, so it is read from the screenshot, never from the build:
  // a build reports the layout strategy only when every one of its screenshots is in layout mode.
  async diffSource(screenshot: Screenshot): Promise<DiffSource> {
    const location = screenshotLocation(screenshot.artefacts);
    if (!location) return 'smart_ignore';
    if (!screenshot.document && (await this.ignoreTypes(location.projectId, location.buildId, screenshot.name)).includes(LAYOUT_MODE)) return 'layout';
    return (await this.strategyOf(location.projectId, location.buildId)) === STRICT_STRATEGY ? 'strict' : 'smart_ignore';
  }

  private async ignoreTypes(projectId: string, buildId: string, screenshotName: string): Promise<string[]> {
    return (await this.mappingsOf(projectId, buildId, screenshotName))[0]?.ignoreTypes ?? [];
  }

  private async layoutDiffBoxes(screenshot: Screenshot): Promise<DiffBoxes | null> {
    const location = screenshotLocation(screenshot.artefacts);
    const key = location ? layoutDiffsKey(location, screenshot.id) : null;
    return key ? readDiffBoxes(this.deps.artefacts, key, screenshot) : null;
  }

  // A build's strategy never changes, so the build is looked up once.
  private buildOf(projectId: string, buildId: string): Promise<Build | null> {
    const aborted = cancelledIfAborted<Build | null>();
    if (aborted) return aborted;
    const known = this.builds.get(buildId);
    if (known && Date.now() - known.at < REUSE.EVIDENCE_CACHE_MS) return raceCancel(known.value);
    const value = detached(() => this.deps.api.getBuild(projectId, buildId));
    this.builds.set(buildId, { at: Date.now(), value });
    value.catch(() => this.builds.delete(buildId));
    return raceCancel(value);
  }

  private async strategyOf(projectId: string, buildId: string): Promise<string | null> {
    return (await this.buildOf(projectId, buildId))?.comparisonStrategy ?? null;
  }

  // The resources that failed to load on this screenshot's page: a stylesheet, image or font that did not arrive is
  // often the whole reason a page looks different. Asked for only when the build recorded any, and never allowed to
  // fail the reading of the changes themselves.
  async networkErrors(ref: ScreenshotRef, screenshot: Screenshot): Promise<NetworkError[]> {
    try {
      const build = await this.buildOf(ref.projectId, ref.buildId);
      if (!build || build.networkErrors <= 0) return [];
      const all = await this.deps.api.getBuildNetworkErrors(ref.buildId);
      return all.find((entry) => entry.screenshotName === screenshot.name)?.errors ?? [];
    } catch {
      return [];
    }
  }

  // Both sides share pixel coordinates in a strict comparison, so the boxes stand for the current image alone.
  private strictDiffBoxes(screenshot: Screenshot): Promise<DiffBoxes | null> {
    const aborted = cancelledIfAborted<DiffBoxes | null>();
    if (aborted) return aborted;
    // A screenshot uploaded again keeps its id, so boxes worked out from its earlier images are not reused.
    const cacheKey = `${screenshot.id}|${screenshot.revision}`;
    const known = this.strictBoxes.get(cacheKey);
    if (known && Date.now() - known.at < REUSE.EVIDENCE_CACHE_MS) return raceCancel(known.value);
    const value = detached(async () => {
      const { baseline, current } = screenshot.artefacts;
      if (!baseline || !current) return null;
      const [a, b] = await Promise.all([this.deps.artefacts.get(baseline, screenshot), this.deps.artefacts.get(current, screenshot)]);
      if (!a || !b) return null;
      return { baseline: [], current: await this.deps.differ.diffBoxes(a, b) };
    });
    for (const key of this.strictBoxes.keys()) if (key.startsWith(`${screenshot.id}|`)) this.strictBoxes.delete(key);
    this.strictBoxes.set(cacheKey, { at: Date.now(), value });
    value.catch(() => this.strictBoxes.delete(cacheKey));
    return raceCancel(value);
  }

  // The current screenshot's page elements, in screenshot pixels; null when none were captured.
  async currentElements(screenshot: Screenshot): Promise<PageElement[] | null> {
    return this.elementsOf(screenshot, 'current');
  }

  // Web screenshots carry the page structure captured with them; a PDF page's elements are its text, read from the PDF.
  async elementsOf(screenshot: Screenshot, side: 'baseline' | 'current'): Promise<PageElement[] | null> {
    const imageKey = screenshot.artefacts[side];
    if (!screenshot.document) return (await readElements(this.deps.artefacts, elementsKeyForImage(imageKey), screenshot))?.elements ?? null;
    const image = imageKey ? buildLocation(imageKey) : null;
    const orgPrefix = screenshotLocation(screenshot.artefacts)?.orgPrefix;
    if (!image || !orgPrefix) return null;
    const documentId = await this.documentId(image.projectId, image.buildId, screenshot.document.name);
    const pdf = documentId ? await this.deps.artefacts.get(sourcePdfKey(orgPrefix, image.projectId, image.buildId, documentId), screenshot) : null;
    // A PDF that cannot be read in time is treated like one with no text: the areas get image crops instead.
    return pdf ? withTimeout(this.deps.pdfText.pageElements(pdf, screenshot.document.page), PDF_TEXT_TIMEOUT_MS).catch(() => null) : null;
  }

  private async documentId(projectId: string, buildId: string, documentName: string): Promise<string | null> {
    return (await this.mappingsOf(projectId, buildId, documentName))[0]?.documentId ?? null;
  }

  // maxChanges lifts the per-area cut for callers that must see every change, such as the review plan.
  async domChanges(screenshot: Screenshot, areas: readonly Area[], limits: { maxChanges?: number } = {}) {
    const [baseline, current] = await Promise.all([this.elementsOf(screenshot, 'baseline'), this.elementsOf(screenshot, 'current')]);
    const available = { baseline: baseline !== null, current: current !== null };
    const pair = screenshot.document ? pairTextElements : pairElements;
    const pairs: ElementPair[] | null = baseline && current ? pair(baseline, current) : null;
    const byArea = new Map<string, AreaDom | null>();
    if (!pairs) {
      for (const area of areas) byArea.set(area.id, null);
      return { available, byArea };
    }
    const explanations = { moves: explainMoves(pairs), resizes: explainResizes(pairs) };
    const layout = (await this.diffSource(screenshot)) === 'layout';
    const { ignore, select } = await this.savedRegions(screenshot);
    const compared = (box: Box) => (select.length === 0 || select.some((region) => intersects(region, box))) && !ignore.some((region) => contains(region, box));
    const perArea = areas.map((area) => {
      const found = diffArea(pairs, area.rect, limits.maxChanges ? { ...DEFAULT_DOM_DIFF_OPTIONS, maxChanges: limits.maxChanges } : undefined, explanations, area.side);
      const diff = { ...found, changes: found.changes.filter((c) => compared(c.box)) };
      // Nor does it count an element that was only pushed by another: the rectangles are elements it could not match.
      return { area, diff: layout ? { ...diff, changes: diff.changes.filter((c) => !CONTENT_KINDS.has(c.kind) && !c.knockOn) } : diff };
    });
    const owner = ownerAreas(perArea.flatMap(({ area, diff }) => diff.changes.map((change) => ({ area, change }))));
    // An area with nothing in it now may be where an element was before it moved or changed; that change is reported
    // under the area the element is in, so this one points there instead of standing as an unexplained pixel change.
    // Keyed per side so a removed element (found by its baseline xpath) is not confused with the sibling that took that xpath on the current side.
    const pairBySide: Record<AreaSide, Map<string, ElementPair>> = { current: new Map(), baseline: new Map() };
    for (const p of pairs) {
      if (p.current) pairBySide.current.set(p.current.elementId, p);
      if (p.baseline) pairBySide.baseline.set(p.baseline.elementId, p);
    }
    // Where each element was on one side, for the elements that left that spot: moved, resized, or gone from the other
    // side. An element that stayed put still covers its pixels. Worked out once per side, not per area.
    const departedOn = new Map<AreaSide, PageElement[]>();
    const departed = (side: AreaSide): PageElement[] => {
      let found = departedOn.get(side);
      if (!found) {
        const other: AreaSide = side === 'current' ? 'baseline' : 'current';
        found = pairs.flatMap((p) => {
          const was = p[side];
          const now = p[other];
          return was && (!now || !sameBox(was.box, now.box)) ? [was] : [];
        });
        departedOn.set(side, found);
      }
      return found;
    };
    const vacatedBy = (area: Area): string[] => {
      const formerSide = area.side === 'current' ? 'baseline' : 'current';
      const former = diffArea(pairs, area.rect, { ...DEFAULT_DOM_DIFF_OPTIONS, maxChanges: Number.MAX_SAFE_INTEGER }, explanations, formerSide).changes;
      const owners = [...new Set(former.map((c) => owner.get(changeKey(c))).filter((id): id is string => id !== undefined && id !== area.id))];
      if (owners.length === 0) return [];
      // The content that left explains the pixels it used to cover and no others: something else that changed in
      // the same spot (an image, a chart) is still an unexplained change. A change stands for the descendants that
      // moved with it, so where they were counts too: a form much larger than the spot still left its inputs' pixels.
      const left = former
        .flatMap((c) => {
          // A change names its element by its current xpath, or by its baseline xpath when it is gone; xpaths shift
          // when a sibling comes or goes, so the pair is found by that id on that side, then read on the former side.
          const pair = c.kind === 'missing' ? pairBySide.baseline.get(c.elementId) : pairBySide.current.get(c.elementId);
          const root = pair?.[formerSide];
          return root ? [root, ...departed(formerSide).filter((e) => isAncestor(root.elementId, e.elementId))] : [];
        })
        .map((element) => element.box)
        .filter((box) => box.width * box.height <= DEFAULT_DOM_DIFF_OPTIONS.wrapperRatio * area.rect.width * area.rect.height);
      const reach = screenshot.document ? VACATED_REACH_PX * DOCUMENT_SCALE : VACATED_REACH_PX;
      return covers(left, area.boxes.length > 0 ? area.boxes : [area.rect], reach) ? owners : [];
    };
    for (const { area, diff } of perArea) {
      const changes = diff.changes.filter((c) => owner.get(changeKey(c)) === area.id).map((c) => ({ ...c, label: labelChange(c) }));
      byArea.set(area.id, { changes, truncated: diff.truncated, sameAs: changes.length > 0 ? [] : vacatedBy(area) });
    }
    return { available, byArea };
  }

  async evidence(request: EvidenceRequest): Promise<EvidencePage> {
    const screenshot = await this.findScreenshot(request);
    const { areas, source } = await this.areas(screenshot);
    const selected = selectAreas(areas, request.areaIds);
    const dom = await this.domChanges(screenshot, selected);
    const imagesFor = this.imagesBySide(screenshot);

    const page: AreaEvidence[] = [];
    const pageImages: CropImage[] = [];
    let textUsed = 0;
    for (const area of selected) {
      const areaDom = dom.byArea.get(area.id) ?? null;
      const explained = isExplained(areaDom);
      const wantsCrops = !explained || request.cropsForExplained === true;
      const images = wantsCrops ? await imagesFor(area.side) : {};
      const cropCount = CROP_ROLES.filter((role) => images[role]).length;
      const size = JSON.stringify({ area, areaDom }).length;
      const fits = textUsed + size <= this.budget.textChars && pageImages.length + cropCount <= this.budget.images;
      if (page.length > 0 && !fits) break;

      const padding = dom.available.baseline && dom.available.current ? EVIDENCE.CROP_PADDING_PX : EVIDENCE.NO_DOM_CROP_PADDING_PX;
      const crops = wantsCrops ? await this.cropArea(screenshot, area, images, pageImages, padding) : null;
      page.push({ area, dom: areaDom, explained, crops });
      textUsed += size;
    }
    const included = new Set(page.map((e) => e.area.id));
    return {
      screenshot,
      domAvailable: dom.available,
      areas: page,
      images: pageImages,
      remainingAreaIds: selected.filter((a) => !included.has(a.id)).map((a) => a.id),
      source,
      allAreas: areas,
    };
  }

  // Advice on switching comparison, from the changes and areas of one screenshot.
  async hints(screenshot: Screenshot, source: DiffSource, areas: readonly Area[], labels: readonly ChangeLabel[]): Promise<ComparisonHint[]> {
    const image = source === 'strict' ? await this.imageSize(screenshot) : null;
    return comparisonHints({ source, screenshotName: screenshot.name, labels, areas, image });
  }

  async imageSize(screenshot: Screenshot): Promise<{ width: number; height: number } | null> {
    const image = screenshot.artefacts.current ? await this.deps.artefacts.get(screenshot.artefacts.current, screenshot) : null;
    return image ? this.deps.cropper.size(image) : null;
  }

  async crops(screenshot: Screenshot, area: Area): Promise<{ crops: CropFile[]; images: CropImage[] }> {
    const images: CropImage[] = [];
    const crops = await this.cropArea(screenshot, area, await this.sourceImages(screenshot, area.side), images);
    return { crops, images };
  }

  private imagesBySide(screenshot: Screenshot): (side: AreaSide) => Promise<Partial<Record<CropRole, Buffer>>> {
    const loaded = new Map<AreaSide, Promise<Partial<Record<CropRole, Buffer>>>>();
    return (side) => {
      const existing = loaded.get(side);
      if (existing) return existing;
      const images = this.sourceImages(screenshot, side);
      loaded.set(side, images);
      return images;
    };
  }

  private async sourceImages(screenshot: Screenshot, side: AreaSide): Promise<Partial<Record<CropRole, Buffer>>> {
    const keys: Record<CropRole, string | null> = {
      baseline: screenshot.artefacts.baseline,
      current: screenshot.artefacts.current,
      diff: side === 'baseline' ? (screenshot.artefacts.baselineDiff ?? screenshot.artefacts.diff) : screenshot.artefacts.diff,
    };
    const entries = await Promise.all(
      CROP_ROLES.map(async (role) => [role, keys[role] ? await this.deps.artefacts.get(keys[role], screenshot) : null] as const),
    );
    return Object.fromEntries(entries.filter((entry): entry is [CropRole, Buffer] => entry[1] !== null));
  }

  private async cropArea(
    screenshot: Screenshot,
    area: Area,
    images: Partial<Record<CropRole, Buffer>>,
    collected: CropImage[],
    padding: number = EVIDENCE.CROP_PADDING_PX,
  ): Promise<CropFile[]> {
    const dir = path.join(this.deps.cropDir, safeSegment(screenshot.id));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const files: CropFile[] = [];
    for (const role of CROP_ROLES) {
      const image = images[role];
      if (!image) continue;
      // Both screenshots are cut at the same place; for a baseline-side area the diff image is the baseline one.
      const crop = await this.deps.cropper.crop(image, pad(area.rect, padding));
      if (!crop) continue;
      const file = path.join(dir, `${safeSegment(area.id)}-${role}.png`);
      await fs.writeFile(file, crop.png, { mode: 0o600 });
      files.push({ role, file, width: crop.width, height: crop.height, sourceRect: crop.source });
      collected.push({ label: `${area.id} ${role}`, png: crop.png });
    }
    return files;
  }
}

export function isExplained(dom: AreaDom | null | undefined): boolean {
  return dom !== null && dom !== undefined && (dom.changes.length > 0 || dom.sameAs.length > 0);
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// Around an element that left, its border, shadow and the gap to its neighbours change with it.
const VACATED_REACH_PX = 8;
const DOCUMENT_SCALE = 300 / 96;
const VACATED_GRID_PX = 4;
const VACATED_COVERED_SHARE = 0.9;

// Whether the given boxes, each widened by reach, cover nearly all of the changed pixels' boxes.
function covers(boxes: readonly Box[], changed: readonly Box[], reach: number): boolean {
  let points = 0;
  let inside = 0;
  for (const box of changed) {
    for (let y = box.y + VACATED_GRID_PX / 2; y < box.y + box.height; y += VACATED_GRID_PX) {
      for (let x = box.x + VACATED_GRID_PX / 2; x < box.x + box.width; x += VACATED_GRID_PX) {
        points += 1;
        if (boxes.some((b) => x >= b.x - reach && x <= b.x + b.width + reach && y >= b.y - reach && y <= b.y + b.height + reach)) inside += 1;
      }
    }
  }
  return points > 0 && inside / points >= VACATED_COVERED_SHARE;
}

// Within a pixel: capture rounding does not make an element move.
function sameBox(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1 && Math.abs(a.width - b.width) < 1 && Math.abs(a.height - b.height) < 1;
}

function contains(outer: Box, inner: Box): boolean {
  return inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.x + inner.width <= outer.x + outer.width + 1 && inner.y + inner.height <= outer.y + outer.height + 1;
}

// The overlapping rectangle of two boxes; width/height are 0 when they do not overlap.
function intersection(a: Box, b: Box): Box {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
}

// A change near two areas is reported once, in the area its element overlaps most.
function ownerAreas(entries: readonly { area: Area; change: ElementChange }[]): Map<string, string> {
  const best = new Map<string, { areaId: string; overlap: number }>();
  for (const { area, change } of entries) {
    const key = changeKey(change);
    const overlap = overlapArea(change.box, area.rect);
    const current = best.get(key);
    if (!current || overlap > current.overlap) best.set(key, { areaId: area.id, overlap });
  }
  return new Map([...best].map(([key, value]) => [key, value.areaId]));
}

function changeKey(change: ElementChange): string {
  return `${change.kind}|${change.elementId}`;
}

function overlapArea(a: Box, b: Box): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function selectAreas(areas: readonly Area[], ids: readonly string[] | undefined): Area[] {
  if (!ids || ids.length === 0) return [...areas];
  const unknown = ids.filter((id) => !areas.some((a) => a.id === id));
  if (unknown.length > 0) {
    throw new NotFoundError(`Unknown area id(s): ${unknown.join(', ')}.`, 'Use smartui_get_diff_areas to list the area ids of this screenshot.');
  }
  return areas.filter((a) => ids.includes(a.id));
}

