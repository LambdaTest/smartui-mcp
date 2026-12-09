import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const REF = { project_id: 'p', build_id: 'b', screenshot_id: 'ss-1' };
const CURRENT = `${BUILD_PREFIX}/base-screenshots/pricing.png`;
const BASELINE = 'org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/base-screenshots/pricing.png';
const DIFF = `${BUILD_PREFIX}/compared-screenshots/cmp-1.png`;

function setup(options: Parameters<typeof testContext>[0] = {}) {
  const ctx = testContext(options);
  ctx.api.screenshots = {
    build: { id: 'b', name: '' },
    screenshots: [screenshot({ id: 'ss-1', artefacts: { current: CURRENT, baseline: BASELINE, diff: DIFF, baselineDiff: null } })],
  };
  ctx.api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, {
    baselineDiffs: [],
    capturedDiffs: [
      { x: 100, y: 100, width: 120, height: 30 },
      { x: 600, y: 500, width: 40, height: 20 },
    ],
  });
  const heading = (text: string) => ({ elementId: '/html/body/h1', tagName: 'H1', textContent: text, box: { x: 100, y: 100, width: 120, height: 30 } });
  ctx.api.setJson('org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/elementsData/pricing.json', { version: 1, capture: { rect: { x: 0, y: 0, width: 1366, height: 900 } }, elements: [heading('Profile settings')] });
  ctx.api.setJson(`${BUILD_PREFIX}/elementsData/pricing.json`, { version: 1, capture: { rect: { x: 0, y: 0, width: 1366, height: 900 } }, elements: [heading('Account settings')] });
  for (const key of [CURRENT, BASELINE, DIFF]) ctx.api.artefacts.set(key, Buffer.from(key.includes('compared') ? 'diff' : key.includes('base-build') ? 'baseline' : 'current'));
  return ctx;
}

const seenAreas = (reviewDir: string) => JSON.parse(fs.readFileSync(`${reviewDir}/p/b.json`, 'utf8')).evidence['ss-1'];

describe('smartui_get_dom_changes', () => {
  it('explains an area from the page structure, leaves the other unexplained, and counts only the explained one as seen', async () => {
    const ctx = setup();
    const { registry } = ctx;
    ctx.api.builds.set('b', build({ id: 'b' }));
    await registry.call('smartui_get_review_next', { project_id: 'p', build_id: 'b' });
    const result = await registry.call('smartui_get_dom_changes', REF);
    expect(data(result).areas[0].dom.changes).toEqual([
      {
        kind: 'text', label: 'needs_verdict', element: '/html/body/h1', tag: 'h1',
        box: { x: 100, y: 100, width: 120, height: 30 }, before: 'Profile settings', after: 'Account settings',
      },
    ]);
    expect(data(result).areas[1].dom.changes).toEqual([]);
    expect(text(result)).toContain('explain 1 of 2 area(s)');
    expect(result.content.some((c) => c.type === 'image')).toBe(false);
    expect(seenAreas(ctx.reviewDir)).toEqual(['a1']);
  });

  it('falls back to wider crops of every area when no page structure was captured, and counts them as seen', async () => {
    const ctx = setup();
    ctx.api.artefacts.delete(`${BUILD_PREFIX}/elementsData/pricing.json`);
    ctx.api.builds.set('b', build({ id: 'b' }));
    await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: 'b' });
    const result = await ctx.registry.call('smartui_get_dom_changes', REF);
    expect(data(result).dom_available).toEqual({ baseline: true, current: false });
    expect(text(result)).toContain('no page structure was captured for the current screenshot; crops of 2 area(s) instead.');
    expect(data(result).areas.map((a: { crops: unknown[] | null }) => a.crops?.length)).toEqual([3, 3]);
    expect(result.content.filter((c) => c.type === 'image')).toHaveLength(6);
    expect(seenAreas(ctx.reviewDir)).toEqual(['a1', 'a2']);
    // More room around the change than an explained area gets.
    expect(ctx.cropper.regions[0]).toEqual({ x: 36, y: 36, width: 248, height: 158 });
  });

  it('removes a review\'s crops when the review is reset', async () => {
    const ctx = setup();
    ctx.api.builds.set('b', build({ id: 'b' }));
    await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: 'b' });
    await ctx.registry.call('smartui_get_change_evidence', REF);
    expect(fs.existsSync(`${ctx.cropDir}/ss-1`)).toBe(true);
    await ctx.registry.call('smartui_clean_local_files', { project_id: 'p', build_id: 'b' });
    expect(fs.existsSync(`${ctx.cropDir}/ss-1`)).toBe(false);
  });

});

describe('strict builds', () => {
  it('takes areas from the changed pixels instead of the Smart Ignore boxes, looking the strategy up once', async () => {
    const ctx = setup();
    ctx.api.builds.set('6472f03f-0275-4376-abec-2f163e8e23d1', build({ id: 'b', comparisonStrategy: 'p2p' }));
    ctx.differ.boxes = [{ x: 0, y: 0, width: 40, height: 40 }];
    const result = await ctx.registry.call('smartui_get_diff_areas', REF);
    expect(data(result)).toMatchObject({ diff_source: 'strict', areas: [{ area_id: 'a1', rect: { x: 0, y: 0, width: 40, height: 40 } }] });
    await ctx.registry.call('smartui_get_dom_changes', REF);
    expect(ctx.differ.calls).toBe(1);
  });

  it('works the areas out again when the screenshot was uploaded again under the same build name', async () => {
    const ctx = setup();
    ctx.api.builds.set('6472f03f-0275-4376-abec-2f163e8e23d1', build({ id: 'b', comparisonStrategy: 'p2p' }));
    // Identical to its baseline when first read.
    ctx.differ.boxes = [];
    expect(data(await ctx.registry.call('smartui_get_diff_areas', REF)).areas).toEqual([]);
    // Same screenshot id and same image key, a new image behind it; the row carries a new revision.
    ctx.differ.boxes = [{ x: 40, y: 240, width: 96, height: 40 }];
    ctx.api.screenshots = { ...ctx.api.screenshots, screenshots: ctx.api.screenshots.screenshots.map((s) => ({ ...s, revision: 'r2' })) };
    const again = await ctx.registry.call('smartui_get_diff_areas', REF);
    expect(data(again).areas).toMatchObject([{ area_id: 'a1', rect: { x: 40, y: 240, width: 96, height: 40 } }]);
    expect(ctx.differ.calls).toBe(2);
  });

  it('keeps the Smart Ignore boxes for Smart Ignore builds', async () => {
    const ctx = setup();
    const result = await ctx.registry.call('smartui_get_diff_areas', REF);
    expect(data(result)).toMatchObject({ diff_source: 'smart_ignore' });
    expect(data(result).areas).toHaveLength(2);
    expect(ctx.differ.calls).toBe(0);
  });
});

describe('smartui_get_change_evidence', () => {
  it('crops only the area the page structure does not explain', async () => {
    const { registry, cropper } = setup();
    const result = await registry.call('smartui_get_change_evidence', REF);
    const areas = data(result).areas;
    expect(areas.map((a: { explained_by_dom: boolean; crops: unknown }) => [a.explained_by_dom, a.crops === null])).toEqual([
      [true, true],
      [false, false],
    ]);
    expect(cropper.regions).toEqual([
      { x: 584, y: 484, width: 72, height: 52 },
      { x: 584, y: 484, width: 72, height: 52 },
      { x: 584, y: 484, width: 72, height: 52 },
    ]);
    const labels = result.content.filter((c) => c.type === 'text').slice(1).map((c) => (c.type === 'text' ? c.text : ''));
    expect(labels).toEqual(['a2 baseline', 'a2 current', 'a2 diff']);
    expect(result.content.filter((c) => c.type === 'image')).toHaveLength(3);
    for (const crop of areas[1].crops) expect(fs.existsSync(crop.file)).toBe(true);
  });

  it('crops explained areas too when asked', async () => {
    const { registry } = setup();
    const result = await registry.call('smartui_get_change_evidence', { ...REF, crops_for_explained: true });
    expect(result.content.filter((c) => c.type === 'image')).toHaveLength(6);
  });

  it('pages by the image budget and names the areas left', async () => {
    const { registry } = setup({ budget: { images: 3 } });
    const first = await registry.call('smartui_get_change_evidence', { ...REF, crops_for_explained: true });
    expect(data(first).areas.map((a: { area_id: string }) => a.area_id)).toEqual(['a1']);
    expect(data(first).remaining_area_ids).toEqual(['a2']);
    expect(text(first)).toContain('1 more area(s) in the next call');
    const second = await registry.call('smartui_get_change_evidence', { ...REF, crops_for_explained: true, area_ids: ['a2'] });
    expect(data(second).remaining_area_ids).toEqual([]);
  });

  it('rejects unknown area ids with a pointer to the areas tool', async () => {
    const { registry } = setup();
    const result = await registry.call('smartui_get_change_evidence', { ...REF, area_ids: ['a9'] });
    expect(data(result).error).toMatchObject({ code: 'not_found', hint: expect.stringContaining('smartui_get_diff_areas') });
  });
});

describe('files kept on disk', () => {
  const crop = { ...REF, x: 0, y: 0, width: 50, height: 50 };
  const current = (ctx: ReturnType<typeof setup>) => fs.readFileSync(`${ctx.cropDir}/ss-1/r0-0-50x50-current.png`, 'utf8');

  it('are read once, and again only when the screenshot was uploaded again', async () => {
    let now = 1_000_000;
    const ctx = setup({ keptFiles: true, now: () => now });
    await ctx.registry.call('smartui_get_crops', crop);
    expect(current(ctx)).toContain('current@');
    const firstRead = ctx.api.artefactRequests.length;
    now += 60_000;
    await ctx.registry.call('smartui_get_crops', crop);
    await ctx.registry.call('smartui_get_dom_changes', REF);
    await ctx.registry.call('smartui_get_crops', crop);
    // Nothing is asked of SmartUI for a file already kept, beyond the page data the second tool reads for the first time.
    expect(ctx.api.artefactRequests.filter((key) => /\.png$/.test(key))).toHaveLength(firstRead);
    // The same screenshot id and the same key, with a new image behind them and a new revision on the row.
    ctx.api.artefacts.set(CURRENT, Buffer.from('uploaded again'));
    now += 60_000;
    ctx.api.screenshots = { ...ctx.api.screenshots, screenshots: ctx.api.screenshots.screenshots.map((s) => ({ ...s, revision: 'r2' })) };
    ctx.api.artefactDownloads.length = 0;
    await ctx.registry.call('smartui_get_crops', crop);
    expect(current(ctx)).toContain('uploaded again@');
    // The baseline and diff images did not change, so they were asked about and not downloaded again.
    expect(ctx.api.artefactDownloads).toEqual([CURRENT]);
  });

  it('give a strict build its changed areas as soon as the row shows the new upload', async () => {
    let now = 1_000_000;
    const ctx = setup({ keptFiles: true, now: () => now });
    ctx.api.builds.set('6472f03f-0275-4376-abec-2f163e8e23d1', build({ id: 'b', comparisonStrategy: 'p2p' }));
    // The areas of a strict build are the pixels that differ between the two kept images.
    ctx.differ.compare = (baseline, current) => (String(current) === 'uploaded again' && String(baseline) === 'baseline' ? [{ x: 40, y: 240, width: 96, height: 40 }] : []);
    expect(data(await ctx.registry.call('smartui_get_diff_areas', REF)).areas).toEqual([]);
    // Ten seconds later it is uploaded again, and five seconds after that the row is read with its new revision.
    now += 10_000;
    ctx.api.artefacts.set(CURRENT, Buffer.from('uploaded again'));
    ctx.api.screenshots = { ...ctx.api.screenshots, screenshots: ctx.api.screenshots.screenshots.map((s) => ({ ...s, revision: 'r2' })) };
    now += 5_000;
    expect(data(await ctx.registry.call('smartui_get_diff_areas', REF)).areas).toMatchObject([{ area_id: 'a1', rect: { x: 40, y: 240, width: 96, height: 40 } }]);
  });
});

describe('smartui_get_crops', () => {
  it('crops an area by id', async () => {
    const { registry, cropper } = setup();
    const result = await registry.call('smartui_get_crops', { ...REF, area_id: 'a1' });
    expect(data(result).crops).toHaveLength(3);
    expect(cropper.regions[0]).toEqual({ x: 84, y: 84, width: 152, height: 62 });
  });

  it('crops any rectangle', async () => {
    const { registry, cropper } = setup();
    await registry.call('smartui_get_crops', { ...REF, x: 0, y: 0, width: 50, height: 50 });
    expect(cropper.regions[0]).toEqual({ x: -16, y: -16, width: 82, height: 82 });
  });

  it('needs exactly one of area_id or a full rectangle', async () => {
    const { registry } = setup();
    for (const args of [{}, { area_id: 'a1', x: 1, y: 1, width: 1, height: 1 }, { x: 1, y: 1 }]) {
      const result = await registry.call('smartui_get_crops', { ...REF, ...args });
      expect(data(result).error.code).toBe('invalid_input');
    }
  });
});
