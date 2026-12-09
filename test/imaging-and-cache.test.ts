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
  type Read = Awaited<ReturnType<ConstructorParameters<typeof CachedArtefactStore>[0]['readArtefact']>>;
  const fresh = (text: string, version: string | null = null): Read => ({ status: 'fresh', bytes: Buffer.from(text), version });
  const dataFiles = (dir: string) => fs.readdirSync(dir).filter((name) => !name.endsWith('.kept.json'));

  it('fetches once, then serves from disk with private permissions', async () => {
    const dir = tempDir();
    const source = { readArtefact: vi.fn(async () => fresh('bytes', '"v1"')) };
    const store = new CachedArtefactStore(source, { dir });
    expect(String(await store.get('org-1/p/b/a.png', 'r1'))).toBe('bytes');
    expect(String(await new CachedArtefactStore(source, { dir }).get('org-1/p/b/a.png', 'r1'))).toBe('bytes');
    expect(source.readArtefact).toHaveBeenCalledTimes(1);
    const [file] = dataFiles(dir);
    expect(file).toMatch(/^[0-9a-f]{64}\.png$/);
    for (const name of fs.readdirSync(dir)) expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
  });

  // A clock the tests move: a copy confirmed in the last 30 seconds is served to any revision without asking.
  const clock = () => {
    let at = 1_000_000;
    return { now: () => at, later: (ms = 31_000) => (at += ms) };
  };

  it('asks again when the screenshot has a new revision, and downloads only what changed', async () => {
    const dir = tempDir();
    const time = clock();
    const stored = { text: 'green button', version: '"v1"' };
    const source = { readArtefact: vi.fn(async (_key: string, known: string | null): Promise<Read> => (known === stored.version ? { status: 'unchanged' } : fresh(stored.text, stored.version))) };
    const store = new CachedArtefactStore(source, { dir, now: time.now });
    expect(String(await store.get('org-1/p/b/login.png', 'r1'))).toBe('green button');
    // The screenshot was uploaded again under the same build name: same key, new file, new revision on its row.
    stored.text = 'red button';
    stored.version = '"v2"';
    time.later();
    expect(String(await store.get('org-1/p/b/login.png', 'r1'))).toBe('green button');
    expect(String(await store.get('org-1/p/b/login.png', 'r2'))).toBe('red button');
    expect(source.readArtefact).toHaveBeenLastCalledWith('org-1/p/b/login.png', '"v1"');
    // A new revision with the same stored file (the row changed, this file did not) costs a check, not a download.
    time.later();
    expect(String(await store.get('org-1/p/b/login.png', 'r3'))).toBe('red button');
    expect(source.readArtefact).toHaveBeenLastCalledWith('org-1/p/b/login.png', '"v2"');
    expect(String(await store.get('org-1/p/b/login.png', 'r3'))).toBe('red button');
    expect(source.readArtefact).toHaveBeenCalledTimes(3);
  });

  it('serves one file to the several screenshot rows that use it without asking again', async () => {
    const dir = tempDir();
    const time = clock();
    const source = { readArtefact: vi.fn(async (_key: string, known: string | null): Promise<Read> => (known ? { status: 'unchanged' } : fresh('pdf', '"v1"'))) };
    const store = new CachedArtefactStore(source, { dir, now: time.now });
    const pages = ['page-1', 'page-2', 'page-3', 'page-4', 'page-5'];
    const readAll = async () => {
      for (const page of pages) await store.get('org-1/p/b/base-screenshots/doc.png', page);
    };
    // Read for five pages in one go: one download, and the pages that follow it within the same moment do not ask.
    await readAll();
    expect(source.readArtefact).toHaveBeenCalledTimes(1);
    // Over later calls each page's revision is confirmed at most once, with a check and never a second download.
    for (let pass = 0; pass < 8; pass++) {
      time.later();
      await readAll();
    }
    expect(source.readArtefact.mock.calls.length).toBeLessThanOrEqual(pages.length);
    expect(source.readArtefact.mock.calls.filter(([, known]) => known === null)).toHaveLength(1);
    // From then on nothing is asked, in this process or the next.
    const settled = source.readArtefact.mock.calls.length;
    time.later();
    await readAll();
    await new CachedArtefactStore(source, { dir, now: time.now }).get('org-1/p/b/base-screenshots/doc.png', 'page-3');
    expect(source.readArtefact).toHaveBeenCalledTimes(settled);
  });

  it('shares one download between readers of different revisions that ask at the same time', async () => {
    const dir = tempDir();
    const source = { readArtefact: vi.fn(async () => fresh('pdf', '"v1"')) };
    const store = new CachedArtefactStore(source, { dir });
    const read = await Promise.all(['page-1', 'page-2', 'page-3'].map((page) => store.get('org-1/p/b/base-screenshots/doc.png', page)));
    expect(read.map(String)).toEqual(['pdf', 'pdf', 'pdf']);
    expect(source.readArtefact).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('serves the kept copy when the routine check of an unchanged screenshot cannot reach SmartUI', async () => {
    const dir = tempDir();
    const time = clock();
    let down = false;
    const source = { readArtefact: vi.fn(async (): Promise<Read> => { if (down) throw new Error('network'); return fresh('x', '"v1"'); }) };
    const store = new CachedArtefactStore(source, { dir, now: time.now, recheckMs: 60_000 });
    await store.get('k.png', 'r1');
    down = true;
    time.later(61_000);
    expect(String(await store.get('k.png', 'r1'))).toBe('x');
    // A revision the copy was never confirmed under cannot be answered from it.
    await expect(store.get('k.png', 'r2')).rejects.toThrow('network');
  });

  it('downloads again a copy kept by an earlier release, which has no version to check', async () => {
    const dir = tempDir();
    const source = { readArtefact: vi.fn(async () => fresh('new', '"v2"')) };
    const first = new CachedArtefactStore(source, { dir });
    await first.get('org-1/p/b/a.png', 'r1');
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.kept.json')) fs.rmSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, dataFiles(dir)[0]!), 'old');
    expect(String(await new CachedArtefactStore(source, { dir }).get('org-1/p/b/a.png', 'r1'))).toBe('new');
    expect(source.readArtefact).toHaveBeenLastCalledWith('org-1/p/b/a.png', null);
  });

  it('checks a copy once more when it has gone unconfirmed for the recheck time', async () => {
    const dir = tempDir();
    let now = 1_000_000;
    const source = { readArtefact: vi.fn(async (_key: string, known: string | null): Promise<Read> => (known ? { status: 'unchanged' } : fresh('x', '"v1"'))) };
    const store = new CachedArtefactStore(source, { dir, recheckMs: 100_000, now: () => now });
    await store.get('k.png', 'r1');
    now += 99_999;
    await store.get('k.png', 'r1');
    expect(source.readArtefact).toHaveBeenCalledTimes(1);
    now += 2;
    expect(String(await store.get('k.png', 'r1'))).toBe('x');
    expect(source.readArtefact).toHaveBeenCalledTimes(2);
    await store.get('k.png', 'r1');
    expect(source.readArtefact).toHaveBeenCalledTimes(2);
  });

  it('drops the kept copy when the file is gone from SmartUI', async () => {
    const dir = tempDir();
    const time = clock();
    let gone = false;
    const source = { readArtefact: vi.fn(async (): Promise<Read> => (gone ? { status: 'missing' } : fresh('x', '"v1"'))) };
    const store = new CachedArtefactStore(source, { dir, now: time.now });
    await store.get('k.png', 'r1');
    gone = true;
    time.later();
    await expect(store.get('k.png', 'r2')).resolves.toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refetches a key after it is invalidated (the server recomputes diff boxes after a region change)', async () => {
    const source = { readArtefact: vi.fn(async () => fresh('boxes', '"v1"')) };
    const store = new CachedArtefactStore(source, { dir: tempDir() });
    await store.get('org-1/p/b/diffs/ss-1.json', 'r1');
    await store.get('org-1/p/b/diffs/ss-1.json', 'r1');
    expect(source.readArtefact).toHaveBeenCalledTimes(1);
    await store.invalidate('org-1/p/b/diffs/ss-1.json');
    await store.get('org-1/p/b/diffs/ss-1.json', 'r1');
    expect(source.readArtefact).toHaveBeenCalledTimes(2);
    expect(source.readArtefact).toHaveBeenLastCalledWith('org-1/p/b/diffs/ss-1.json', null);
  });

  it('shares one download between concurrent requests and does not cache misses', async () => {
    const source = { readArtefact: vi.fn(async (key: string): Promise<Read> => (key.endsWith('missing') ? { status: 'missing' } : fresh('x'))) };
    const store = new CachedArtefactStore(source, { dir: tempDir() });
    await Promise.all([store.get('k', 'r1'), store.get('k', 'r1'), store.get('k', 'r1')]);
    expect(source.readArtefact).toHaveBeenCalledTimes(1);
    await store.get('missing', 'r1');
    await store.get('missing', 'r1');
    expect(source.readArtefact).toHaveBeenCalledTimes(3);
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
    await new CachedArtefactStore({ readArtefact: async () => ({ status: 'missing' as const }) }, { dir, maxBytes: 100, maxAgeMs: 7 * 24 * 3600_000 }).prune();
    expect(fs.readdirSync(dir).sort()).toEqual(['newest']);
  });
});
