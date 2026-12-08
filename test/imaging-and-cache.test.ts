import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { CachedArtefactStore } from '../src/artefacts/artefact-store.js';
import { SharpCropper } from '../src/imaging/cropper.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-test-'));

function png(width: number, height: number, noisy = false): Promise<Buffer> {
  if (!noisy) return sharp({ create: { width, height, channels: 3, background: '#3366cc' } }).png().toBuffer();
  return sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).png().toBuffer();
}

describe('SharpCropper', () => {
  const cropper = new SharpCropper();

  it('cuts the region at native size', async () => {
    const crop = await cropper.crop(await png(800, 600), { x: 100, y: 50, width: 120, height: 30 });
    expect(crop).toMatchObject({ source: { x: 100, y: 50, width: 120, height: 30 }, width: 120, height: 30 });
    expect((await sharp(crop!.png).metadata()).width).toBe(120);
  });

  it('clamps a region that runs off the image and rejects one fully outside', async () => {
    const image = await png(200, 100);
    expect((await cropper.crop(image, { x: -16, y: 80, width: 50, height: 50 }))?.source).toEqual({ x: 0, y: 80, width: 34, height: 20 });
    expect(await cropper.crop(image, { x: 300, y: 300, width: 10, height: 10 })).toBeNull();
  });

  it('scales down only regions larger than the edge limit', async () => {
    const crop = await cropper.crop(await png(3000, 400), { x: 0, y: 0, width: 3000, height: 400 }, { maxEdge: 1000 });
    expect(crop).toMatchObject({ width: 1000, height: 133 });
  });

  it('keeps shrinking until the crop fits the byte limit', async () => {
    const crop = await cropper.crop(await png(600, 600, true), { x: 0, y: 0, width: 600, height: 600 }, { maxBytes: 60_000 });
    expect(crop!.png.length).toBeLessThanOrEqual(60_000);
    expect(crop!.width).toBeLessThan(600);
  });
});

describe('CachedArtefactStore', () => {
  it('fetches once, then serves from disk with private permissions', async () => {
    const dir = tempDir();
    const source = { getArtefact: vi.fn(async () => Buffer.from('bytes')) };
    const store = new CachedArtefactStore(source, { dir });
    expect(String(await store.get('org-1/p/b/a.png'))).toBe('bytes');
    expect(String(await new CachedArtefactStore(source, { dir }).get('org-1/p/b/a.png'))).toBe('bytes');
    expect(source.getArtefact).toHaveBeenCalledTimes(1);
    const [file] = fs.readdirSync(dir);
    expect(file).toMatch(/^[0-9a-f]{64}\.png$/);
    expect(fs.statSync(path.join(dir, file!)).mode & 0o777).toBe(0o600);
  });

  it('refetches a key after it is invalidated (the server recomputes diff boxes after a region change)', async () => {
    const source = { getArtefact: vi.fn(async () => Buffer.from('boxes')) };
    const store = new CachedArtefactStore(source, { dir: tempDir() });
    await store.get('org-1/p/b/diffs/ss-1.json');
    await store.get('org-1/p/b/diffs/ss-1.json');
    expect(source.getArtefact).toHaveBeenCalledTimes(1);
    await store.invalidate('org-1/p/b/diffs/ss-1.json');
    await store.get('org-1/p/b/diffs/ss-1.json');
    expect(source.getArtefact).toHaveBeenCalledTimes(2);
  });

  it('shares one download between concurrent requests and does not cache misses', async () => {
    const source = { getArtefact: vi.fn(async (key: string) => (key.endsWith('missing') ? null : Buffer.from('x'))) };
    const store = new CachedArtefactStore(source, { dir: tempDir() });
    await Promise.all([store.get('k'), store.get('k'), store.get('k')]);
    expect(source.getArtefact).toHaveBeenCalledTimes(1);
    await store.get('missing');
    await store.get('missing');
    expect(source.getArtefact).toHaveBeenCalledTimes(3);
  });

  it('prunes old files and keeps the newest within the size cap', async () => {
    const dir = tempDir();
    const write = (name: string, bytes: number, ageMs: number) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, Buffer.alloc(bytes));
      const time = (Date.now() - ageMs) / 1000;
      fs.utimesSync(file, time, time);
    };
    write('old', 10, 10 * 24 * 3600_000);
    write('newest', 60, 1_000);
    write('older', 60, 60_000);
    await new CachedArtefactStore({ getArtefact: async () => null }, { dir, maxBytes: 100, maxAgeMs: 7 * 24 * 3600_000 }).prune();
    expect(fs.readdirSync(dir).sort()).toEqual(['newest']);
  });
});
