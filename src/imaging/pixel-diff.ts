import { MAX_IMAGE_PIXELS } from '../constants/index.js';
import sharp from 'sharp';
import type { Box } from '../domain/types.js';

export interface PixelDiffOptions {
  cellPx: number;
  minChangedPixels: number;
  mergeCells: number;
  maxBoxes: number;
}

// Strict comparison marks every changed pixel; SmartUI keeps no boxes for it, so they are rebuilt the way its
// strict-regions work does: changed pixels counted on a grid, busy cells merged with neighbours into boxes.
export const DEFAULT_PIXEL_DIFF: PixelDiffOptions = { cellPx: 8, minChangedPixels: 2, mergeCells: 2, maxBoxes: 200 };

export interface PixelDiffer {
  diffBoxes(baseline: Buffer, current: Buffer): Promise<Box[]>;
}

const MAX_INPUT_PIXELS = MAX_IMAGE_PIXELS;

interface Raster {
  data: Buffer;
  width: number;
  height: number;
}

export class SharpPixelDiffer implements PixelDiffer {
  constructor(private readonly options: PixelDiffOptions = DEFAULT_PIXEL_DIFF) {}

  async diffBoxes(baseline: Buffer, current: Buffer): Promise<Box[]> {
    const [a, b] = await Promise.all([decode(baseline), decode(current)]);
    return boxesFromRasters(a, b, this.options);
  }
}

async function decode(image: Buffer): Promise<Raster> {
  const { data, info } = await sharp(image, { limitInputPixels: MAX_INPUT_PIXELS }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

export function boxesFromRasters(a: Raster, b: Raster, options: PixelDiffOptions = DEFAULT_PIXEL_DIFF): Box[] {
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  const cols = Math.ceil(width / options.cellPx);
  const rows = Math.ceil(height / options.cellPx);
  const counts = new Uint32Array(cols * rows);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixelDiffers(a, b, x, y)) counts[Math.floor(y / options.cellPx) * cols + Math.floor(x / options.cellPx)]! += 1;
    }
  }
  const busy = new Uint8Array(cols * rows);
  for (let i = 0; i < counts.length; i++) if (counts[i]! >= options.minChangedPixels) busy[i] = 1;
  return components(busy, cols, rows, options)
    .map((c) => clampToImage(c, width, height))
    .sort((p, q) => q.width * q.height - p.width * p.height)
    .slice(0, options.maxBoxes);
}

// A pixel that exists in only one image (the page got longer or shorter) is a change.
function pixelDiffers(a: Raster, b: Raster, x: number, y: number): boolean {
  const inA = x < a.width && y < a.height;
  const inB = x < b.width && y < b.height;
  if (inA !== inB) return true;
  const i = (y * a.width + x) * 4;
  const j = (y * b.width + x) * 4;
  return a.data[i] !== b.data[j] || a.data[i + 1] !== b.data[j + 1] || a.data[i + 2] !== b.data[j + 2] || a.data[i + 3] !== b.data[j + 3];
}

// Busy cells within mergeCells of each other belong to one box.
function components(busy: Uint8Array, cols: number, rows: number, options: PixelDiffOptions): Box[] {
  const seen = new Uint8Array(busy.length);
  const boxes: Box[] = [];
  const reach = options.mergeCells;
  for (let start = 0; start < busy.length; start++) {
    if (!busy[start] || seen[start]) continue;
    let minC = cols, minR = rows, maxC = 0, maxR = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length > 0) {
      const cell = stack.pop()!;
      const c = cell % cols;
      const r = Math.floor(cell / cols);
      minC = Math.min(minC, c); maxC = Math.max(maxC, c);
      minR = Math.min(minR, r); maxR = Math.max(maxR, r);
      for (let dr = -reach; dr <= reach; dr++) {
        for (let dc = -reach; dc <= reach; dc++) {
          const nr = r + dr;
          const nc = c + dc;
          if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) continue;
          const next = nr * cols + nc;
          if (busy[next] && !seen[next]) {
            seen[next] = 1;
            stack.push(next);
          }
        }
      }
    }
    boxes.push({ x: minC * options.cellPx, y: minR * options.cellPx, width: (maxC - minC + 1) * options.cellPx, height: (maxR - minR + 1) * options.cellPx });
  }
  return boxes;
}

function clampToImage(box: Box, width: number, height: number): Box {
  return { x: box.x, y: box.y, width: Math.min(box.width, width - box.x), height: Math.min(box.height, height - box.y) };
}
