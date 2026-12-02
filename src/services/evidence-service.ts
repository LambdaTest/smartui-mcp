import fs from 'node:fs/promises';
import path from 'node:path';
import { EVIDENCE } from '../constants/index.js';
import { readDiffBoxes, readElements } from '../artefacts/readers.js';
import type { ArtefactStore } from '../artefacts/artefact-store.js';
import { toAreas } from '../domain/areas.js';
import { buildLocation, diffBoxesKey, elementsKeyForImage } from '../domain/artefact-path.js';
import { labelChange, type ChangeLabel } from '../domain/classify.js';
import { diffArea, pairElements, type ElementChange, type ElementPair } from '../domain/dom-diff.js';
import { pad } from '../domain/geometry.js';
import type { Area, Box, DiffBoxes, Screenshot } from '../domain/types.js';
import { NotFoundError } from '../errors.js';
import type { ImageCropper } from '../imaging/cropper.js';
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
  cropDir: string;
  budget?: Partial<EvidenceBudget>;
}

export class EvidenceService {
  private readonly budget: EvidenceBudget;

  constructor(private readonly deps: EvidenceServiceDeps) {
    this.budget = { textChars: EVIDENCE.TEXT_BUDGET_CHARS, images: EVIDENCE.IMAGE_BUDGET, ...deps.budget };
  }

  async findScreenshot(ref: ScreenshotRef): Promise<Screenshot> {
    const { screenshots } = await this.deps.api.getBuildScreenshots(ref.projectId, ref.buildId);
    const screenshot = screenshots.find((s) => s.id === ref.screenshotId);
    if (!screenshot) {
      throw new NotFoundError(`Screenshot ${ref.screenshotId} is not in build ${ref.buildId}.`, 'Use smartui_list_screenshots to find the ss_id.');
    }
    return screenshot;
  }

  async diffBoxes(screenshot: Screenshot): Promise<DiffBoxes | null> {
    const location = screenshot.artefacts.current ? buildLocation(screenshot.artefacts.current) : null;
    return location ? readDiffBoxes(this.deps.artefacts, diffBoxesKey(location, screenshot.id)) : null;
  }

  async areas(screenshot: Screenshot): Promise<{ boxes: DiffBoxes | null; areas: Area[] }> {
    const boxes = await this.diffBoxes(screenshot);
    return { boxes, areas: toAreas(boxes?.current ?? []) };
  }

  async domChanges(screenshot: Screenshot, areas: readonly Area[]) {
    const [baseline, current] = await Promise.all([
      readElements(this.deps.artefacts, elementsKeyForImage(screenshot.artefacts.baseline)),
      readElements(this.deps.artefacts, elementsKeyForImage(screenshot.artefacts.current)),
    ]);
    const available = { baseline: baseline !== null, current: current !== null };
    const pairs: ElementPair[] | null = baseline && current ? pairElements(baseline.elements, current.elements) : null;
    const byArea = new Map<string, AreaDom | null>();
    for (const area of areas) {
      if (!pairs) {
        byArea.set(area.id, null);
        continue;
      }
      const diff = diffArea(pairs, area.rect);
      byArea.set(area.id, { changes: diff.changes.map((c) => ({ ...c, label: labelChange(c) })), truncated: diff.truncated });
    }
    return { available, byArea };
  }

  async evidence(request: EvidenceRequest): Promise<EvidencePage> {
    const screenshot = await this.findScreenshot(request);
    const { areas } = await this.areas(screenshot);
    const selected = selectAreas(areas, request.areaIds);
    const dom = await this.domChanges(screenshot, selected);
    const images = await this.sourceImages(screenshot);

    const page: AreaEvidence[] = [];
    const pageImages: CropImage[] = [];
    let textUsed = 0;
    for (const area of selected) {
      const areaDom = dom.byArea.get(area.id) ?? null;
      const explained = (areaDom?.changes.length ?? 0) > 0;
      const wantsCrops = !explained || request.cropsForExplained === true;
      const cropCount = wantsCrops ? CROP_ROLES.filter((role) => images[role]).length : 0;
      const size = JSON.stringify({ area, areaDom }).length;
      const fits = textUsed + size <= this.budget.textChars && pageImages.length + cropCount <= this.budget.images;
      if (page.length > 0 && !fits) break;

      const crops = wantsCrops ? await this.cropArea(screenshot, area, images, pageImages) : null;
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
    };
  }

  async crops(ref: ScreenshotRef, region: Box, name: string): Promise<{ screenshot: Screenshot; crops: CropFile[]; images: CropImage[] }> {
    const screenshot = await this.findScreenshot(ref);
    const images: CropImage[] = [];
    const area: Area = { id: name, rect: region, boxes: [region] };
    const crops = await this.cropArea(screenshot, area, await this.sourceImages(screenshot), images);
    return { screenshot, crops, images };
  }

  private async sourceImages(screenshot: Screenshot): Promise<Partial<Record<CropRole, Buffer>>> {
    const keys: Record<CropRole, string | null> = {
      baseline: screenshot.artefacts.baseline,
      current: screenshot.artefacts.current,
      diff: screenshot.artefacts.diff,
    };
    const entries = await Promise.all(
      CROP_ROLES.map(async (role) => [role, keys[role] ? await this.deps.artefacts.get(keys[role]) : null] as const),
    );
    return Object.fromEntries(entries.filter((entry): entry is [CropRole, Buffer] => entry[1] !== null));
  }

  private async cropArea(
    screenshot: Screenshot,
    area: Area,
    images: Partial<Record<CropRole, Buffer>>,
    collected: CropImage[],
  ): Promise<CropFile[]> {
    const dir = path.join(this.deps.cropDir, safeSegment(screenshot.id));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const files: CropFile[] = [];
    for (const role of CROP_ROLES) {
      const image = images[role];
      if (!image) continue;
      // Diff boxes are in current-screenshot pixels; the baseline is cut at the same place.
      const crop = await this.deps.cropper.crop(image, pad(area.rect, EVIDENCE.CROP_PADDING_PX));
      if (!crop) continue;
      const file = path.join(dir, `${safeSegment(area.id)}-${role}.png`);
      await fs.writeFile(file, crop.png, { mode: 0o600 });
      files.push({ role, file, width: crop.width, height: crop.height, sourceRect: crop.source });
      collected.push({ label: `${area.id} ${role}`, png: crop.png });
    }
    return files;
  }
}

function selectAreas(areas: readonly Area[], ids: readonly string[] | undefined): Area[] {
  if (!ids || ids.length === 0) return [...areas];
  const unknown = ids.filter((id) => !areas.some((a) => a.id === id));
  if (unknown.length > 0) {
    throw new NotFoundError(`Unknown area id(s): ${unknown.join(', ')}.`, 'Use smartui_get_diff_areas to list the area ids of this screenshot.');
  }
  return areas.filter((a) => ids.includes(a.id));
}

function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}
