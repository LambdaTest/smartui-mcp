import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { boxesFromRasters, SharpPixelDiffer } from '../src/imaging/pixel-diff.js';

const raster = (width: number, height: number, paint: (x: number, y: number) => number = () => 255) => {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.fill(paint(x, y), (y * width + x) * 4, (y * width + x) * 4 + 4);
  return { data, width, height };
};

describe('boxesFromRasters', () => {
  it('returns nothing for identical images', () => {
    expect(boxesFromRasters(raster(64, 64), raster(64, 64))).toEqual([]);
  });

  it('boxes a changed patch on the 8px grid', () => {
    const changed = raster(64, 64, (x, y) => (x >= 20 && x < 30 && y >= 10 && y < 14 ? 0 : 255));
    expect(boxesFromRasters(raster(64, 64), changed)).toEqual([{ x: 16, y: 8, width: 16, height: 8 }]);
  });

  it('ignores a cell with a single stray pixel', () => {
    expect(boxesFromRasters(raster(64, 64), raster(64, 64, (x, y) => (x === 5 && y === 5 ? 0 : 255)))).toEqual([]);
  });

  it('merges nearby changes and keeps distant ones apart', () => {
    const changed = raster(200, 64, (x, y) => ((x >= 0 && x < 4 && y < 4) || (x >= 20 && x < 24 && y < 4) || (x >= 180 && x < 184 && y < 4) ? 0 : 255));
    expect(boxesFromRasters(raster(200, 64), changed)).toEqual([
      { x: 0, y: 0, width: 24, height: 8 },
      { x: 176, y: 0, width: 8, height: 8 },
    ]);
  });

  it('counts the part only one image has as changed', () => {
    expect(boxesFromRasters(raster(32, 32), raster(32, 48))).toEqual([{ x: 0, y: 32, width: 32, height: 16 }]);
  });
});

describe('SharpPixelDiffer', () => {
  it('decodes real PNGs', async () => {
    const png = (badge: boolean) =>
      sharp({ create: { width: 120, height: 80, channels: 4, background: '#ffffff' } })
        .composite(badge ? [{ input: { create: { width: 30, height: 20, channels: 4, background: '#dc2626' } }, left: 60, top: 40 }] : [])
        .png()
        .toBuffer();
    expect(await new SharpPixelDiffer().diffBoxes(await png(false), await png(true))).toEqual([{ x: 56, y: 40, width: 40, height: 24 }]);
  });
});
