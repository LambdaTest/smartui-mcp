// Which dashboard a link opens: a project with GDPR compliance on is shown in the EU dashboard. The flag comes with
// every build response, so it is noted there and asked for on its own only when no build response has named it.
import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { data, testContext } from './helpers/context.js';
import { build, screenshot } from './helpers/fixtures.js';

const P = '01M8XDBAG6Q1BF5WB57J9RPFFV';
const BID = '505fe274-0308-4c04-af66-4bda3d7e30bf';

function apiAnswering(project: unknown, status = 200) {
  const urls: URL[] = [];
  const clock = { at: 1_000_000 };
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    if (status !== 200) return new Response('bad request', { status });
    return new Response(JSON.stringify({ data: [{ buildId: BID, projectId: P, name: 'b1', buildNumber: 1 }], total: 1, ...(project === undefined ? {} : { project }) }));
  });
  const http = new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} });
  return { api: new DesSmartUIApi(http, () => clock.at), urls, clock };
}

describe('the GDPR flag of a project', () => {
  it('is read from a build response and kept, so links cost no request of their own', async () => {
    const { api, urls } = apiAnswering({ gdprCompliance: true });
    await api.getBuild(P, BID);
    expect(await api.projectGdpr(P)).toBe(true);
    expect(await api.projectGdpr(P)).toBe(true);
    expect(urls).toHaveLength(1);
  });

  it('is asked for once through the latest build when no build response has named it yet', async () => {
    const { api, urls } = apiAnswering({ gdprCompliance: false });
    expect(await api.projectGdpr(P)).toBe(false);
    expect(await api.projectGdpr(P)).toBe(false);
    expect(urls).toHaveLength(1);
    expect(urls[0]!.searchParams.get('limit')).toBe('1');
  });

  it('is asked for once by callers that ask at the same time', async () => {
    const { api, urls } = apiAnswering({ gdprCompliance: true });
    expect(await Promise.all([api.projectGdpr(P), api.projectGdpr(P), api.projectGdpr(P)])).toEqual([true, true, true]);
    expect(urls).toHaveLength(1);
  });

  it('is unknown when the response does not carry it, and is not asked for again for a minute', async () => {
    const { api, urls, clock } = apiAnswering(undefined);
    expect(await api.projectGdpr(P)).toBeNull();
    clock.at += 59_000;
    expect(await api.projectGdpr(P)).toBeNull();
    expect(urls).toHaveLength(1);
    clock.at += 2_000;
    expect(await api.projectGdpr(P)).toBeNull();
    expect(urls).toHaveLength(2);
  });

  it('is unknown, without failing the caller, when the build endpoint fails', async () => {
    const { api, urls } = apiAnswering(undefined, 400);
    await expect(api.projectGdpr(P)).resolves.toBeNull();
    await expect(api.projectGdpr(P)).resolves.toBeNull();
    expect(urls).toHaveLength(1);
  });
});

describe('links of a project with GDPR compliance on', () => {
  it('open the EU dashboard from a screenshot list and a review result', async () => {
    const ctx = testContext();
    ctx.api.gdpr = true;
    ctx.api.builds.set(BID, build({ id: BID, name: 'eu-run' }));
    ctx.api.screenshots = { build: { id: BID, name: 'eu-run', type: 'omni', category: 'omni' }, screenshots: [screenshot({ id: 'ss-1', name: 'Pricing', status: 'new' })] };
    const at = { project_id: P, build_id: BID };
    const listed = data(await ctx.registry.call('smartui_list_screenshots', at));
    expect(listed.build_dashboard_url).toBe(`https://eu-smartui.example.com/builds/${P}?searchBuild=eu-run`);
    expect(listed.screenshots[0].dashboard_url).toContain(`https://eu-smartui.example.com/test/omni/${P}/${BID}/Pricing?`);
    await ctx.registry.call('smartui_get_review_next', at);
    const finished = data(await ctx.registry.call('smartui_finish_review', at));
    expect(finished.build_dashboard_url).toContain('https://eu-smartui.example.com/');
    expect(finished.changes[0].example_url).toContain('https://eu-smartui.example.com/test/omni/');
  });

  it('are left out when the flag cannot be read', async () => {
    const ctx = testContext();
    ctx.api.gdpr = null;
    ctx.api.latest = build({ id: BID, name: 'b1' });
    ctx.api.screenshots = { build: { id: BID, name: 'b1', type: 'omni', category: 'omni' }, screenshots: [screenshot({ id: 'ss-1', name: 'Pricing' })] };
    const built = data(await ctx.registry.call('smartui_get_build', { project_id: P }));
    expect(built.build.dashboard_url).toBeUndefined();
    const listed = data(await ctx.registry.call('smartui_list_screenshots', { project_id: P, build_id: BID }));
    expect(listed.build_dashboard_url).toBeUndefined();
    expect(listed.screenshots[0].dashboard_url).toBeUndefined();
  });
});
