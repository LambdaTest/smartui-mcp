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
  // A clock the tests move, and a screenshot row as it was read from SmartUI at the clock's time.
  const clock = () => {
    let at = 1_000_000;
    return { now: () => at, later: (ms = 60_000) => (at += ms), row: (revision: string) => ({ revision, listedAt: at }) };
  };
  // Storage that holds one file per key and answers "unchanged" to a caller that has its version, as S3 does.
  const storage = (text: string, versions = true) => {
    const stored = { text, version: 1 };
    const tag = () => (versions ? `"v${stored.version}"` : null);
    const readArtefact = vi.fn(async (_key: string, known: string | null): Promise<Read> => (known !== null && known === tag() ? { status: 'unchanged' } : fresh(stored.text, tag())));
    return { source: { readArtefact }, readArtefact, rewrite: (next: string) => Object.assign(stored, { text: next, version: stored.version + 1 }), downloads: () => readArtefact.mock.results.length };
  };

  it('fetches once, then serves from disk with private permissions', async () => {
    const dir = tempDir();
    const time = clock();
    const { source, readArtefact } = storage('bytes');
    const store = new CachedArtefactStore(source, { dir, now: time.now });
    expect(String(await store.get('org-1/p/b/a.png', time.row('r1')))).toBe('bytes');
    time.later();
    expect(String(await new CachedArtefactStore(source, { dir, now: time.now }).get('org-1/p/b/a.png', time.row('r1')))).toBe('bytes');
    expect(readArtefact).toHaveBeenCalledTimes(1);
    const [file] = dataFiles(dir);
    expect(file).toMatch(/^[0-9a-f]{64}\.png$/);
    for (const name of fs.readdirSync(dir)) expect(fs.statSync(path.join(dir, name)).mode & 0o777).toBe(0o600);
  });

  it('gives the new file as soon as a row with a new revision asks, however soon after the last read', async () => {
    const time = clock();
    const { source, readArtefact, rewrite } = storage('green button');
    const store = new CachedArtefactStore(source, { dir: tempDir(), now: time.now });
    const key = 'org-1/p/b/login.png';
    const before = time.row('r1');
    expect(String(await store.get(key, before))).toBe('green button');
    // Ten seconds later the screenshot is uploaded again under the same build name: same key, new file, new revision on its row.
    time.later(10_000);
    rewrite('red button');
    time.later(5_000);
    expect(String(await store.get(key, time.row('r2')))).toBe('red button');
    expect(readArtefact).toHaveBeenLastCalledWith(key, '"v1"');
    // A new revision with the same stored file (the row changed, this file did not) costs a question, not a download.
    time.later();
    const calls = readArtefact.mock.calls.length;
    expect(String(await store.get(key, time.row('r3')))).toBe('red button');
    expect(readArtefact).toHaveBeenLastCalledWith(key, '"v2"');
    expect(readArtefact).toHaveBeenCalledTimes(calls + 1);
    expect(String(await store.get(key, time.row('r3')))).toBe('red button');
    expect(readArtefact).toHaveBeenCalledTimes(calls + 1);
  });

  it('never answers a row with a new revision from the read of a row with the old one', async () => {
    const time = clock();
    const { source, rewrite } = storage('old');
    const store = new CachedArtefactStore(source, { dir: tempDir(), now: time.now });
    const stale = time.row('r1');
    await store.get('k.png', stale);
    time.later();
    rewrite('new');
    time.later();
    // The two ask at the same moment: one still holds the row from before the upload, the other the row after it.
    const [first, second] = await Promise.all([store.get('k.png', stale), store.get('k.png', time.row('r2'))]);
    expect(String(first)).toBe('old');
    expect(String(second)).toBe('new');
  });

  it('does not take a file for current when it was uploaded again while it was being read', async () => {
    const time = clock();
    let stored = 'green button';
    // The read takes two seconds; the answer is what storage held when it was asked.
    const source = { readArtefact: vi.fn(async (): Promise<Read> => { const sent = stored; time.later(2_000); return fresh(sent, `"${sent}"`); }) };
    const store = new CachedArtefactStore(source, { dir: tempDir(), now: time.now });
    const reading = store.get('k.png', time.row('r1'));
    stored = 'red button';
    await reading;
    // The row read after the upload has a new revision, and the copy was asked for before that row was read.
    expect(String(await store.get('k.png', time.row('r2')))).toBe('red button');
  });

  it('serves one file to all the screenshot rows that use it for one download and nothing more', async () => {
    const dir = tempDir();
    const time = clock();
    const { source, readArtefact } = storage('pdf');
    const store = new CachedArtefactStore(source, { dir, now: time.now });
    const key = 'org-1/p/b/base-screenshots/doc.png';
    const pages = Array.from({ length: 40 }, (_, index) => `page-${index + 1}`);
    // Forty pages of one PDF, their rows read in one list: the file is downloaded for the first and is current for the rest.
    const listed = pages.map((page) => time.row(page));
    time.later(1_000);
    for (const row of listed) await store.get(key, row);
    expect(readArtefact).toHaveBeenCalledTimes(1);
    // Later calls read the list again; nothing changed, so the same revisions come back and nothing is asked, in any order or process.
    for (let pass = 0; pass < 3; pass++) {
      time.later();
      for (const page of [...pages].reverse()) await store.get(key, time.row(page));
    }
    time.later();
    await new CachedArtefactStore(source, { dir, now: time.now }).get(key, time.row('page-33'));
    expect(readArtefact).toHaveBeenCalledTimes(1);
  });

  it('does not lose what it knows when the storage gives no version for a file', async () => {
    const time = clock();
    const { source, readArtefact } = storage('pdf', false);
    const store = new CachedArtefactStore(source, { dir: tempDir(), now: time.now });
    await store.get('k.png', time.row('r1'));
    time.later();
    await store.get('k.png', time.row('r2'));
    expect(readArtefact).toHaveBeenCalledTimes(2);
    // The second read sent the same bytes, so both revisions hold for the file and neither asks again.
    time.later();
    await store.get('k.png', time.row('r1'));
    await store.get('k.png', time.row('r2'));
    expect(readArtefact).toHaveBeenCalledTimes(2);
  });

  it('shares one download between readers of different rows that ask at the same time', async () => {
    const dir = tempDir();
    const time = clock();
    const { source, readArtefact } = storage('pdf');
    const store = new CachedArtefactStore(source, { dir, now: time.now });
    const rows = ['page-1', 'page-2', 'page-3'].map((page) => time.row(page));
    time.later(1_000);
    const read = await Promise.all(rows.map((row) => store.get('org-1/p/b/base-screenshots/doc.png', row)));
    expect(read.map(String)).toEqual(['pdf', 'pdf', 'pdf']);
    expect(readArtefact).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('serves the kept copy when the routine check of an unchanged screenshot cannot reach SmartUI', async () => {
    const time = clock();
    let down = false;
    const source = { readArtefact: vi.fn(async (): Promise<Read> => { if (down) throw new Error('network'); return fresh('x', '"v1"'); }) };
    const store = new CachedArtefactStore(source, { dir: tempDir(), now: time.now, recheckMs: 60_000 });
    await store.get('k.png', time.row('r1'));
    down = true;
    time.later(61_000);
    expect(String(await store.get('k.png', time.row('r1')))).toBe('x');
    // A revision the copy was never confirmed under cannot be answered from it.
    await expect(store.get('k.png', time.row('r2'))).rejects.toThrow('network');
  });

  it('downloads again a copy kept by an earlier release, which has no version to check', async () => {
    const dir = tempDir();
    const time = clock();
    const { source, readArtefact, rewrite } = storage('first');
    await new CachedArtefactStore(source, { dir, now: time.now }).get('org-1/p/b/a.png', time.row('r1'));
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.kept.json')) fs.rmSync(path.join(dir, name));
    rewrite('new');
    expect(String(await new CachedArtefactStore(source, { dir, now: time.now }).get('org-1/p/b/a.png', time.row('r1')))).toBe('new');
    expect(readArtefact).toHaveBeenLastCalledWith('org-1/p/b/a.png', null);
  });

  it('checks a copy once more when it has gone unconfirmed for the recheck time', async () => {
    const time = clock();
    const { source, readArtefact } = storage('x');
    const store = new CachedArtefactStore(source, { dir: tempDir(), recheckMs: 100_000, now: time.now });
    const row = time.row('r1');
    await store.get('k.png', row);
    time.later(99_999);
    await store.get('k.png', row);
    expect(readArtefact).toHaveBeenCalledTimes(1);
    time.later(2);
    expect(String(await store.get('k.png', row))).toBe('x');
    expect(readArtefact).toHaveBeenCalledTimes(2);
    await store.get('k.png', row);
    expect(readArtefact).toHaveBeenCalledTimes(2);
  });

  it('drops the kept copy when the file is gone from SmartUI', async () => {
    const dir = tempDir();
    const time = clock();
    let gone = false;
    const source = { readArtefact: vi.fn(async (): Promise<Read> => (gone ? { status: 'missing' } : fresh('x', '"v1"'))) };
    const store = new CachedArtefactStore(source, { dir, now: time.now });
    await store.get('k.png', time.row('r1'));
    gone = true;
    time.later();
    await expect(store.get('k.png', time.row('r2'))).resolves.toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refetches a key after it is invalidated (the server recomputes diff boxes after a region change)', async () => {
    const time = clock();
    const { source, readArtefact } = storage('boxes');
    const store = new CachedArtefactStore(source, { dir: tempDir(), now: time.now });
    const row = time.row('r1');
    await store.get('org-1/p/b/diffs/ss-1.json', row);
    await store.get('org-1/p/b/diffs/ss-1.json', row);
    expect(readArtefact).toHaveBeenCalledTimes(1);
    await store.invalidate('org-1/p/b/diffs/ss-1.json');
    await store.get('org-1/p/b/diffs/ss-1.json', row);
    expect(readArtefact).toHaveBeenCalledTimes(2);
    expect(readArtefact).toHaveBeenLastCalledWith('org-1/p/b/diffs/ss-1.json', null);
  });

  it('shares one download between concurrent requests and does not cache misses', async () => {
    const time = clock();
    const source = { readArtefact: vi.fn(async (key: string): Promise<Read> => (key.endsWith('missing') ? { status: 'missing' } : fresh('x', '"v1"'))) };
    const store = new CachedArtefactStore(source, { dir: tempDir(), now: time.now });
    const row = time.row('r1');
    await Promise.all([store.get('k', row), store.get('k', row), store.get('k', row)]);
    expect(source.readArtefact).toHaveBeenCalledTimes(1);
    await store.get('missing', row);
    await store.get('missing', row);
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
