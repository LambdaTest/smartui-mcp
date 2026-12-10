import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BASE = 'org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build';
const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const shot = (id: string, name: string) =>
  screenshot({ id, name, artefacts: { current: `${BUILD_PREFIX}/base-screenshots/${name}.png`, baseline: `${BASE}/base-screenshots/${name}.png`, diff: null, baselineDiff: null } });
const el = (elementId: string, text: string, y: number) => ({ elementId, tagName: 'DIV', textContent: text, box: { x: 100, y, width: 400, height: 30 } });

// A build where only "fares" was taken in layout mode: its strategy is the build default, not "layout".
function mixedBuild() {
  const ctx = testContext();
  ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, comparisonStrategy: 'smart-ignore' }));
  ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [shot('fares-1', 'fares'), shot('home-1', 'home')] };
  ctx.api.mappingsFor = (name) => [
    { browser: 'chrome', resolution: '1366', page: null, documentId: null, totalPages: 0, ignoreTypes: name === 'fares' ? ['layout'] : [], currentScreenshotId: `${name}-1`, baselineScreenshotId: null, regions: [] },
  ];
  for (const name of ['fares', 'home']) {
    // Smart Ignore saw a price change and a new banner on both pages.
    ctx.api.setJson(`${BUILD_PREFIX}/diffs/${name}-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 100, y: 100, width: 400, height: 30 }, { x: 100, y: 300, width: 400, height: 30 }] });
    ctx.api.setJson(`${BASE}/elementsData/${name}.json`, { elements: [el('/html/body/div[1]', '$350', 100), el('/html/body/p', 'Terms apply', 305)] });
    // The banner is new and pushes the terms line down, into the banner's own area.
    ctx.api.setJson(`${BUILD_PREFIX}/elementsData/${name}.json`, { elements: [el('/html/body/div[1]', '$870', 100), el('/html/body/div[2]', 'Sale ends today', 300), el('/html/body/p', 'Terms apply', 335)] });
  }
  // The layout comparison only could not match the banner.
  ctx.api.setJson(`${BUILD_PREFIX}/layout-diffs/fares-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 100, y: 300, width: 400, height: 30 }] });
  return ctx;
}

const ref = (id: string) => ({ project_id: 'p', build_id: BUILD_ID, screenshot_id: id });
const kinds = (result: Awaited<ReturnType<ReturnType<typeof testContext>['registry']['call']>>) =>
  data(result).areas.flatMap((a: { dom: { changes: { kind: string; after?: string }[] } | null }) => (a.dom?.changes ?? []).map((c) => `${c.kind}:${c.after ?? ''}`));

describe('screenshots taken in layout mode', () => {
  it('takes areas from the layout comparison and leaves content changes out', async () => {
    const { registry } = mixedBuild();
    const areas = await registry.call('smartui_get_diff_areas', ref('fares-1'));
    expect(data(areas)).toMatchObject({ diff_source: 'layout', areas: [{ rect: { x: 100, y: 300, width: 400, height: 30 } }] });
    expect(kinds(await registry.call('smartui_get_dom_changes', ref('fares-1')))).toEqual(['new:Sale ends today']);
  });

  it('decides per screenshot: the same build still reports content changes on a normal screenshot', async () => {
    const { registry } = mixedBuild();
    expect(data(await registry.call('smartui_get_diff_areas', ref('home-1'))).diff_source).toBe('smart_ignore');
    expect(kinds(await registry.call('smartui_get_dom_changes', ref('home-1')))).toEqual(['text:$870', 'new:Sale ends today', 'moved:']);
  });

  it('says no boxes are stored when a layout screenshot was compared before they were saved', async () => {
    const ctx = mixedBuild();
    ctx.api.artefacts.delete(`${BUILD_PREFIX}/layout-diffs/fares-1.json`);
    const result = await ctx.registry.call('smartui_get_diff_areas', ref('fares-1'));
    expect(data(result)).toMatchObject({ diff_source: 'layout', diff_boxes_found: false, areas: [] });
    expect(text(result)).toContain('no diff boxes are stored');
  });
});

describe('testinfo ignoreType', () => {
  const mappingsFrom = async (ignoreType: unknown) => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ data: { Screenshots: [{ screenshotname: 'fares', ignoreType, Images: [{ browserName: 'chrome', screenshotMapping: [{ resolution: '1366', tobeComparedScreenshotData: { screenshotId: 's1' } }] }] }] } })),
    );
    const api = new DesSmartUIApi(new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl, sleep: async () => {} }));
    return (await api.getScreenshotMappings('p', 'b', 'fares'))[0]?.ignoreTypes;
  };

  it('reads the JSON array SmartUI stores as a string', async () => {
    expect(await mappingsFrom('["layout"]')).toEqual(['layout']);
    expect(await mappingsFrom('')).toEqual([]);
    expect(await mappingsFrom('not json')).toEqual([]);
  });
});
