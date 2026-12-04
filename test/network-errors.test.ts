// Resources that failed to load while a page was captured: shown on the build and next to a screenshot's changes.
import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const failed = [
  { status: '404', url: 'https://shop.example/missing.css', resourceType: 'stylesheet', browser: 'chrome', viewport: '1280' },
  { status: '500', url: 'https://shop.example/banner.png', resourceType: 'image', browser: 'chrome', viewport: '1280' },
];

function setup(networkErrors: number) {
  const ctx = testContext();
  const shot = screenshot({ id: 'ss-1', name: 'Checkout', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/ss-1.png`, baseline: null, diff: null, baselineDiff: null } });
  ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, number: 7, networkErrors }));
  ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [shot] };
  ctx.api.networkErrors = [{ screenshotName: 'Checkout', pageUrl: 'https://shop.example/checkout', errors: failed }, { screenshotName: 'Home', pageUrl: null, errors: [] }];
  ctx.api.setJson(shot.artefacts.current!, {});
  return ctx;
}
const at = { project_id: 'p', build_id: BUILD_ID };

describe('network errors on a build', () => {
  it('are listed per screenshot, with the count in the summary line', async () => {
    const ctx = setup(2);
    const result = await ctx.registry.call('smartui_get_build', at);
    expect(text(result)).toContain('2 resource(s) failed to load on 1 page(s).');
    expect(data(result).build.network_error_count).toBe(2);
    expect(data(result).network_errors).toEqual([
      { screenshot: 'Checkout', page_url: 'https://shop.example/checkout', network_errors: [
        { status: '404', resource_type: 'stylesheet', url: 'https://shop.example/missing.css', browser: 'chrome', viewport: '1280' },
        { status: '500', resource_type: 'image', url: 'https://shop.example/banner.png', browser: 'chrome', viewport: '1280' },
      ] },
    ]);
  });

  it('cost no request when the build recorded none', async () => {
    const ctx = setup(0);
    const result = await ctx.registry.call('smartui_get_build', at);
    expect(data(result).network_errors).toBeUndefined();
    expect(data(result).build.network_error_count).toBe(0);
    await ctx.registry.call('smartui_get_dom_changes', { ...at, screenshot_id: 'ss-1' });
    expect(ctx.api.networkErrorReads).toBe(0);
  });

  it('do not fail the build read when they cannot be fetched', async () => {
    const ctx = setup(2);
    ctx.api.getBuildNetworkErrors = async () => Promise.reject(new Error('boom'));
    const result = await ctx.registry.call('smartui_get_build', at);
    expect(result.isError).toBeUndefined();
    expect(data(result).network_errors).toBeUndefined();
  });
});

describe('network errors next to a screenshot\'s changes', () => {
  it('are shown by the page-changes tool and the evidence tool for that screenshot', async () => {
    const ctx = setup(2);
    for (const tool of ['smartui_get_dom_changes', 'smartui_get_change_evidence']) {
      const result = await ctx.registry.call(tool, { ...at, screenshot_id: 'ss-1' });
      expect(text(result), tool).toContain('2 resource(s) failed to load on this page (network_errors).');
      expect(data(result).network_errors, tool).toHaveLength(2);
      expect(data(result).network_errors[0], tool).toMatchObject({ status: '404', resource_type: 'stylesheet' });
    }
  });

  it('are left out for a screenshot whose page loaded everything', async () => {
    const ctx = setup(2);
    ctx.api.networkErrors = [{ screenshotName: 'Home', pageUrl: null, errors: failed }];
    const result = await ctx.registry.call('smartui_get_dom_changes', { ...at, screenshot_id: 'ss-1' });
    expect(data(result).network_errors).toBeUndefined();
    expect(text(result)).not.toContain('failed to load');
  });

  it('never fail the reading of the changes', async () => {
    const ctx = setup(2);
    ctx.api.getBuildNetworkErrors = async () => Promise.reject(new Error('boom'));
    const result = await ctx.registry.call('smartui_get_dom_changes', { ...at, screenshot_id: 'ss-1' });
    expect(result.isError).toBeUndefined();
  });

  it('are cut to 20 with a count of the rest', async () => {
    const ctx = setup(30);
    ctx.api.networkErrors = [{ screenshotName: 'Checkout', pageUrl: null, errors: Array.from({ length: 30 }, (_, i) => ({ ...failed[0]!, url: `https://shop.example/${i}.css` })) }];
    const out = data(await ctx.registry.call('smartui_get_dom_changes', { ...at, screenshot_id: 'ss-1' }));
    expect(out.network_errors).toHaveLength(20);
    expect(out.more_network_errors).toBe(10);
  });
});

describe('the build errors request', () => {
  it('flattens SmartUI\'s screenshot, browser and viewport nesting, and is reused for the build', async () => {
    const body = { total: 2, buildId: 'b', screenshots: [{ name: 'Checkout', url: 'https://shop.example/checkout', browsers: { chrome: { '1280': [{ statusCode: '404', url: 'https://shop.example/missing.css', resourceType: 'stylesheet' }] }, firefox: { '1280': [{ statusCode: '500', url: 'https://shop.example/a.png', resourceType: 'image' }], '375': null } } }] };
    const fetchImpl = vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify(body)));
    const api = new DesSmartUIApi(new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }));
    const first = await api.getBuildNetworkErrors('b');
    await api.getBuildNetworkErrors('b');
    expect(first).toEqual([{ screenshotName: 'Checkout', pageUrl: 'https://shop.example/checkout', errors: [
      { status: '404', url: 'https://shop.example/missing.css', resourceType: 'stylesheet', browser: 'chrome', viewport: '1280' },
      { status: '500', url: 'https://shop.example/a.png', resourceType: 'image', browser: 'firefox', viewport: '1280' },
    ] }]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchImpl.mock.calls[0]![0])).pathname).toBe('/des-smartui/3.0/build/b/errors');
  });

  it('reads a build with no errors, which SmartUI sends as null', async () => {
    const api = new DesSmartUIApi(new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => 'x', fetchImpl: (async () => new Response('{"total":0,"buildId":"b","screenshots":null}')) as unknown as typeof fetch, sleep: async () => {} }));
    expect(await api.getBuildNetworkErrors('b')).toEqual([]);
  });
});
