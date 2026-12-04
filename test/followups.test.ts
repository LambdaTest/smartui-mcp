import { describe, expect, it } from 'vitest';
import { diffArea, pairElements } from '../src/domain/dom-diff.js';
import type { PageElement } from '../src/domain/elements.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';

function el(elementId: string, box: [number, number, number, number], extra: Partial<PageElement> = {}): PageElement {
  const [x, y, width, height] = box;
  return { elementId, tag: elementId.split('/').pop()!.replace(/\[.*/, ''), attrId: null, classes: [], text: '', box: { x, y, width, height }, styles: {}, state: '[]', ...extra };
}

describe('a container that appeared or went', () => {
  const AREA = { x: 0, y: 0, width: 400, height: 200 };
  const banner = [
    el('/html/body/div[1]', [10, 10, 300, 80]),
    el('/html/body/div[1]/h2', [10, 10, 300, 30], { text: 'Maintenance tonight' }),
    el('/html/body/div[1]/div', [10, 40, 300, 50]),
    el('/html/body/div[1]/div/p', [10, 40, 300, 20], { text: 'From 10pm to 11pm.' }),
  ];
  const rest = [el('/html/body', [0, 0, 400, 200])];

  it('is reported with the text inside it', () => {
    const { changes } = diffArea(pairElements(rest, [...rest, ...banner]), AREA);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'new', elementId: '/html/body/div[1]', after: 'Maintenance tonight From 10pm to 11pm.', descendants: 3 });
  });

  it('removed, carries what it said', () => {
    const { changes } = diffArea(pairElements([...rest, ...banner], rest), AREA);
    expect(changes[0]).toMatchObject({ kind: 'missing', before: 'Maintenance tonight From 10pm to 11pm.' });
  });

  it('keeps its own text when it has some, and long text is cut', () => {
    const own = [el('/html/body/p', [10, 10, 300, 30], { text: 'Own words' }), el('/html/body/p/span', [10, 10, 50, 30], { text: 'inner' })];
    expect(diffArea(pairElements(rest, [...rest, ...own]), AREA).changes[0]).toMatchObject({ after: 'Own words' });
    const long = [el('/html/body/div[1]', [10, 10, 300, 80]), ...[1, 2, 3, 4].map((n) => el(`/html/body/div[1]/p[${n}]`, [10, 10 + n * 15, 300, 15], { text: 'x'.repeat(80) + n }))];
    const after = diffArea(pairElements(rest, [...rest, ...long]), AREA).changes[0]!.after!;
    expect(after).toHaveLength(200);
    expect(after.endsWith('…')).toBe(true);
  });
});

describe('smartui_list_screenshots without a build', () => {
  it('lists the latest build and names the build it used', async () => {
    const ctx = testContext();
    ctx.api.latest = build({ id: BUILD_ID, number: 7 });
    ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [screenshot({ id: 'ss-1' })] };
    const result = await ctx.registry.call('smartui_list_screenshots', { project_id: 'p' });
    expect(data(result).build_id).toBe(BUILD_ID);
    expect(data(result).screenshots[0].screenshot_id).toBe('ss-1');
    expect(data(result).screenshots[0].ss_id).toBeUndefined();
    expect(text(result)).toContain(`Latest build 7 (build_id ${BUILD_ID})`);
  });

  it('says so when the project has no builds', async () => {
    const ctx = testContext();
    ctx.api.latest = null;
    const result = await ctx.registry.call('smartui_list_screenshots', { project_id: 'p' });
    expect(data(result).error).toMatchObject({ code: 'not_found', message: 'Project p has no builds.' });
  });
});

describe('a region that would be refused', () => {
  function setup() {
    const ctx = testContext({ writes: 'confirm' });
    const shot = screenshot({ id: 'ss-1', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/ss-1.png`, baseline: null, diff: null, baselineDiff: null } });
    ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID }));
    ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [shot] };
    ctx.api.mappings = [{ browser: 'chrome', resolution: '1366', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [{ id: 'r-select-1', type: 'select', rect: { x: 0, y: 0, width: 200, height: 100 }, raw: { id: 'r-select-1' } }] as never }];
    ctx.api.setJson(shot.artefacts.current!, {});
    return ctx;
  }
  const add = { project_id: 'p', build_id: BUILD_ID, screenshot_id: 'ss-1', action: 'add', region_type: 'ignore', x: 300, y: 300, width: 100, height: 40 };

  it('is refused before the user is asked', async () => {
    const ctx = setup();
    let asked = 0;
    const result = await ctx.registry.call('smartui_edit_region', add, { confirm: async () => (asked++, 'accepted') });
    expect(asked).toBe(0);
    expect(text(result)).toContain('either ignore or select regions');
    expect(ctx.api.savedRegions).toHaveLength(0);
  });

  it('gets no confirmation id on a client that cannot ask', async () => {
    const result = await setup().registry.call('smartui_edit_region', add);
    expect(data(result).confirmation_id).toBeUndefined();
    expect(data(result).error.code).toBe('invalid_input');
  });
});
