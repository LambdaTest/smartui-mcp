// Layout mode is set per screenshot. SmartUI reports the layout strategy for a build only when every screenshot name
// is in layout mode, so a strict build can hold layout snapshots (QA 9 Dec: g2-changes read as p2p).
import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { buildComparison, defaultComparison } from '../src/domain/comparison.js';
import { data, testContext, text } from './helpers/context.js';
import { build, screenshot } from './helpers/fixtures.js';

const P = 'p';
const BID = '2853a14c-7ebf-4076-bf28-495722e802a0';

function setup(layout: string[] | null, strategy = 'p2p') {
  const ctx = testContext();
  ctx.api.latest = build({ id: BID, name: 'g2-changes', comparisonStrategy: strategy });
  ctx.api.builds.set(BID, ctx.api.latest);
  ctx.api.screenshots = {
    build: { id: BID, name: 'g2-changes', type: 'omni', category: 'omni', comparisonStrategy: strategy },
    screenshots: ['Checkout', 'Checkout layout', 'Pricing layout'].map((name, i) => screenshot({ id: `ss-${i}`, name, status: 'changes_found' })),
  };
  ctx.api.layoutModeNames = layout;
  return ctx;
}

describe('the comparison of a build', () => {
  it('is mixed when only some screenshot names are in layout mode, and names them', async () => {
    const ctx = setup(['Checkout layout', 'Pricing layout']);
    const result = data(await ctx.registry.call('smartui_get_build', { project_id: P }));
    expect(result.build).toMatchObject({ comparison_strategy: 'p2p', comparison: 'mixed', layout_mode_screenshots: { count: 2, of: 3, names: ['Checkout layout', 'Pricing layout'] } });
  });

  it('is layout when every name is, and the build default otherwise', async () => {
    expect(data(await setup(['Checkout', 'Checkout layout', 'Pricing layout']).registry.call('smartui_get_build', { project_id: P })).build.comparison).toBe('layout');
    const none = data(await setup([]).registry.call('smartui_get_build', { project_id: P })).build;
    expect(none.comparison).toBe('strict');
    expect(none.layout_mode_screenshots).toBeUndefined();
    expect(data(await setup([], 'smart-ignore').registry.call('smartui_get_build', { project_id: P })).build.comparison).toBe('smart_ignore');
  });

  it('is left out, without failing the build, when the screenshot settings cannot be read', async () => {
    const ctx = setup(null);
    ctx.api.layoutModeFails = true;
    const result = await ctx.registry.call('smartui_get_build', { project_id: P });
    expect(data(result).build.comparison).toBeUndefined();
    expect(text(result)).toMatch(/^Build /);
  });

  it('maps the stored strategies', () => {
    expect(defaultComparison('p2p')).toBe('strict');
    expect(defaultComparison('smart-ignore')).toBe('smart_ignore');
    expect(defaultComparison(null)).toBe('smart_ignore');
    expect(buildComparison('layout', { names: ['a'], layout: [] })).toBe('layout');
  });
});

describe('the comparison of each listed screenshot', () => {
  it('is layout for a layout-mode screenshot and the build default for the rest', async () => {
    const ctx = setup(['Checkout layout', 'Pricing layout']);
    const rows = data(await ctx.registry.call('smartui_list_screenshots', { project_id: P, build_id: BID })).screenshots as { name: string; comparison: string }[];
    expect(Object.fromEntries(rows.map((r) => [r.name, r.comparison]))).toEqual({ Checkout: 'strict', 'Checkout layout': 'layout', 'Pricing layout': 'layout' });
  });

  it('is left out when the screenshot settings cannot be read', async () => {
    const ctx = setup(null);
    ctx.api.layoutModeFails = true;
    const rows = data(await ctx.registry.call('smartui_list_screenshots', { project_id: P, build_id: BID })).screenshots as { comparison?: string }[];
    expect(rows.every((r) => r.comparison === undefined)).toBe(true);
  });
});

describe('reading the layout-mode names', () => {
  function api(pages: { screenshotname: string; ignoreType: string }[][]) {
    const offsets: number[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const offset = Number(url.searchParams.get('offset'));
      offsets.push(offset);
      return new Response(JSON.stringify({ data: { Screenshots: pages[offset / 50] ?? [] } }));
    });
    const http = new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
    return { api: new DesSmartUIApi(http), offsets };
  }

  it('pages through the names, reads the ignore types, and reuses the answer', async () => {
    const first = Array.from({ length: 50 }, (_, i) => ({ screenshotname: `page-${i}`, ignoreType: i === 3 ? '["layout"]' : '' }));
    const { api: smartui, offsets } = api([first, [{ screenshotname: 'last', ignoreType: '["layout","text"]' }]]);
    const modes = await smartui.getLayoutModeNames(P, BID);
    expect(modes.names).toHaveLength(51);
    expect(modes.layout).toEqual(['page-3', 'last']);
    expect(offsets).toEqual([0, 50]);
    await smartui.getLayoutModeNames(P, BID);
    expect(offsets).toEqual([0, 50]);
  });
});
