// How much the package asks of the SmartUI servers: every case here was a way one tool call became many requests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { duringCall } from '../src/mcp/cancellation.js';
import { FileReviewStore } from '../src/review/review-store.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

type Reply = (url: URL, init: RequestInit | undefined) => Response | Promise<Response> | undefined;
function client(...replies: Reply[]) {
  const calls: { url: URL; method: string }[] = [];
  const sleeps: number[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method ?? 'GET' });
    for (const reply of replies) {
      const response = await reply(url, init);
      if (response) return response;
    }
    return new Response('not found', { status: 404 });
  });
  let clock = 0;
  const http = new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 });
  const api = new DesSmartUIApi(http, () => clock);
  return { api, http, calls, sleeps, advance: (ms: number) => (clock += ms), to: (p: string) => calls.filter((c) => c.url.pathname === p).length };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const LIST = '/smartui/2.0/build/screenshots';
const BUILDS = '/des-smartui/3.0/build';
const PROJECTS = '/des-smartui/3.0/project';
const oneShot: Reply = (url) => (url.pathname === LIST ? json({ screenshots: [{ captured_image_id: 's1', screenshot_name: 'Home', status: 'Changes found' }], build: { build_id: 'b1' } }) : undefined);

describe('the screenshot list of a build', () => {
  it('is asked for once and reused for the calls that follow', async () => {
    const c = client(oneShot);
    await c.api.getBuildScreenshots('p', 'b1');
    await c.api.getBuildScreenshots('p', 'b1');
    await Promise.all([c.api.getBuildScreenshots('p', 'b1'), c.api.getBuildScreenshots('p', 'b1')]);
    expect(c.to(LIST)).toBe(1);
  });

  it('is asked for again when a status is about to be shown or changed, after a while, and after a write', async () => {
    const c = client(oneShot, (url, init) => (init?.method === 'PUT' ? json({ message: 'ok' }) : undefined));
    await c.api.getBuildScreenshots('p', 'b1');
    await c.api.getBuildScreenshots('p', 'b1', undefined, { fresh: true });
    expect(c.to(LIST)).toBe(2);
    c.advance(31_000);
    await c.api.getBuildScreenshots('p', 'b1');
    expect(c.to(LIST)).toBe(3);
    await c.api.updateScreenshots({ activity: 'approve', projectId: 'p', buildId: 'b1', baselineBuildId: null, screenshotIds: ['s1'], approver: 'u' });
    await c.api.getBuildScreenshots('p', 'b1');
    expect(c.to(LIST)).toBe(4);
  });
});

describe('a wrong id, or nothing to list', () => {
  const notFound = () => json({ message: 'Unable to find smartui build associated with project :shop' }, 400);

  it('asked for one name, is an empty list with no further requests', async () => {
    const c = client((url) => (url.pathname === LIST ? notFound() : undefined));
    expect((await c.api.getBuildScreenshots('p', 'b1', 'Home')).screenshots).toEqual([]);
    expect(c.calls).toHaveLength(1);
  });

  it('is an empty list, not a missing build, when the build exists', async () => {
    const c = client((url) => (url.pathname === LIST ? notFound() : url.pathname === BUILDS ? json({ data: [{ buildId: 'b1', projectId: 'p' }] }) : undefined));
    expect((await c.api.getBuildScreenshots('p', 'b1')).screenshots).toEqual([]);
    expect(c.to(PROJECTS)).toBe(0);
  });

  it('names a wrong build without asking for the project list', async () => {
    const c = client((url) => (url.pathname === LIST ? notFound() : url.pathname === BUILDS ? json({ data: [] }) : undefined));
    await expect(c.api.getBuildScreenshots('p', 'nope')).rejects.toMatchObject({ code: 'not_found', message: 'Build "nope" was not found in this project.' });
    expect(c.to(PROJECTS)).toBe(0);
    expect(c.calls).toHaveLength(2);
  });

  it('asks for the project list only once the project id has turned out not to be one', async () => {
    const c = client(
      (url) => (url.pathname === LIST ? notFound() : url.pathname === BUILDS ? json({ message: 'Unable to find project info' }, 404) : undefined),
      (url) => (url.pathname === PROJECTS ? json({ data: [{ projectId: 'id-1', name: 'shop' }] }) : undefined),
    );
    await expect(c.api.getBuildScreenshots('shop', 'b1')).rejects.toMatchObject({ code: 'invalid_input', hint: 'Call again with project_id "id-1".' });
    expect(c.to(PROJECTS)).toBe(1);
  });
});

describe('the project list', () => {
  it('is reused while paging through it', async () => {
    const c = client((url) => (url.pathname === PROJECTS ? json({ data: [{ projectId: 'p1', name: 'a' }] }) : undefined));
    await c.api.listProjects();
    await c.api.listProjects();
    await c.api.listProjects('a');
    expect(c.to(PROJECTS)).toBe(2);
    c.advance(61_000);
    await c.api.listProjects();
    expect(c.to(PROJECTS)).toBe(3);
  });

  it('is read again on the next call when it came back incomplete, and reused once it is complete', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ projectId: `p${i}` }));
    let secondPageFails = true;
    const c = client((url, init) => {
      if (url.pathname !== PROJECTS) return undefined;
      const { offset } = JSON.parse(String(init?.body)) as { offset: number };
      if (offset === 0) return json({ data: full, actualProjects: 1500 });
      return secondPageFails ? json({ message: 'down' }, 500) : json({ data: [{ projectId: 'p1000' }], actualProjects: 1500 });
    });
    expect((await c.api.listProjects()).complete).toBe(false);
    const afterIncomplete = c.to(PROJECTS);
    secondPageFails = false;
    const list = await c.api.listProjects();
    expect(c.to(PROJECTS)).toBeGreaterThan(afterIncomplete);
    expect(list).toMatchObject({ complete: true });
    expect(list.projects).toHaveLength(1001);
    const afterComplete = c.to(PROJECTS);
    await c.api.listProjects();
    expect(c.to(PROJECTS)).toBe(afterComplete);
  });
});

describe('retries', () => {
  it('wait as long as the server asks, and not all at the same moment', async () => {
    let n = 0;
    const c = client(() => (n++ === 0 ? json({ message: 'slow down' }, 429, { 'retry-after': '4' }) : json({ data: [] })));
    await c.api.listBuilds('p', 5, 0);
    expect(c.sleeps).toEqual([4000]);
  });

  it('give up instead of sleeping through a long wait', async () => {
    const c = client(() => json({ message: 'slow down' }, 429, { 'retry-after': '30' }));
    await expect(c.api.listBuilds('p', 5, 0)).rejects.toMatchObject({ retryable: true });
    expect(c.calls).toHaveLength(1);
    expect(c.sleeps).toEqual([]);
  });

  it('spread out by a random share of the wait', async () => {
    const waits = (random: number) => {
      const sleeps: number[] = [];
      let n = 0;
      const http = new HttpClient({
        baseUrl: 'https://api.example.com', authorization: () => 'x', sleep: async (ms) => void sleeps.push(ms), random: () => random,
        fetchImpl: (async () => (n++ < 2 ? new Response('down', { status: 503 }) : new Response('{}'))) as unknown as typeof fetch,
      });
      return http.json('GET', '/x').then(() => sleeps);
    };
    expect(await waits(0)).toEqual([150, 300]);
    expect(await waits(0.999)).toEqual([450, 899]);
  });

  it('do not follow a request that ran into our own time limit', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const fetchImpl = vi.fn(async () => Promise.reject(timeout));
    const http = new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => 'x', sleep: async () => {}, fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(http.json('GET', '/x')).rejects.toMatchObject({ code: 'upstream' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('a call the client cancelled', () => {
  it('makes no further requests', async () => {
    const c = client(oneShot);
    const cancel = new AbortController();
    cancel.abort();
    await expect(duringCall(cancel.signal, () => c.api.getBuildScreenshots('p', 'b1'))).rejects.toMatchObject({ code: 'cancelled' });
    expect(c.calls).toHaveLength(0);
  });

  it('cancelling one of two calls that share a fetch does not fail the other', async () => {
    const c = client(oneShot);
    const cancel = new AbortController();
    const cancelled = duringCall(cancel.signal, () => c.api.getBuildScreenshots('p', 'b1'));
    const other = c.api.getBuildScreenshots('p', 'b1');
    cancel.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' });
    expect((await other).screenshots).toHaveLength(1);
    expect(c.to(LIST)).toBe(1);
  });

  it('the same holds for other shared fetches, such as listProjects', async () => {
    const projects: Reply = (url) =>
      url.pathname === PROJECTS ? json({ data: [{ projectId: 'p1', name: 'Shop', platform: 'web', projectType: 'web', projectCategory: 'web', total: 0 }], total: 1 }) : undefined;
    const c = client(projects);
    const cancel = new AbortController();
    const cancelled = duringCall(cancel.signal, () => c.api.listProjects());
    const other = c.api.listProjects();
    cancel.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled' });
    expect((await other).projects).toHaveLength(1);
    expect(c.to(PROJECTS)).toBe(1);
  });

  it('stops waiting for a comparison part-way', async () => {
    const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
    const ctx = testContext();
    const shot = screenshot({ id: 'ss-1', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/pricing.png`, baseline: null, diff: null, baselineDiff: null } });
    ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, comparisonStrategy: 'smart-ignore' }));
    ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [shot] };
    ctx.api.mappings = [{ browser: 'chrome', resolution: '1366', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [] }];
    ctx.api.setJson(shot.artefacts.current!, {});
    const cancel = new AbortController();
    ctx.api.getComparison = async (request) => {
      ctx.api.comparisonRequests.push(request);
      if (ctx.api.comparisonRequests.length === 2) cancel.abort();
      return { state: 'in_progress' };
    };
    const result = await ctx.registry.call('smartui_edit_region', { project_id: 'p', build_id: BUILD_ID, screenshot_id: 'ss-1', action: 'add', region_type: 'ignore', x: 10, y: 10, width: 100, height: 30 }, { signal: cancel.signal });
    expect(ctx.api.comparisonRequests).toHaveLength(2);
    expect(ctx.api.savedRegions).toHaveLength(1);
    expect(result.isError).toBeUndefined();
    expect(data(result).saved_but_not_confirmed).toBe(true);
  });
});

describe('planning a review', () => {
  it('takes a bounded number of screenshots and says how many it left out', async () => {
    const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
    const ctx = testContext({ maxScreenshots: 2 });
    const shots = [1, 2, 3, 4, 5].map((n) => screenshot({ id: `ss-${n}`, name: `Page ${n}`, artefacts: { current: `${BUILD_PREFIX}/base-screenshots/p${n}.png`, baseline: null, diff: null, baselineDiff: null } }));
    ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID }));
    ctx.api.screenshots = { build: { id: BUILD_ID, name: 'big' }, screenshots: shots };
    await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: BUILD_ID });
    const planned = new Set(ctx.api.artefactRequests.map((key) => /diffs\/(ss-\d)\.json/.exec(key)?.[1]).filter(Boolean));
    expect([...planned].sort()).toEqual(['ss-1', 'ss-2']);
    const finish = await ctx.registry.call('smartui_finish_review', { project_id: 'p', build_id: BUILD_ID });
    expect(data(finish).outcome).toBe('needs_person');
    expect(JSON.stringify(data(finish).needs_person)).toContain('3 more open screenshot(s) were not looked at');
    expect(data(finish).proposed_actions.approve_screenshot_ids).toEqual([]);
    expect(text(finish)).toContain('needs_person');
  });
});

describe('the review lock', () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-lock-'));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('stays with whoever holds it for as long as they work, however long that is', async () => {
    // The lock would count as abandoned after 400 ms; the holder works for 900 ms and touches it every 25 ms.
    // Wide margins, so a busy machine that delays a beat does not decide the result.
    const store = new FileReviewStore(dir(), { staleMs: 400, beatMs: 25, waitMs: 150 });
    let secondRan = false;
    const first = store.withLock('p', 'b', async () => {
      await wait(900);
      return 'first';
    });
    await wait(550);
    await expect(store.withLock('p', 'b', async () => (secondRan = true))).rejects.toMatchObject({ message: 'Another client is updating this review.' });
    expect(secondRan).toBe(false);
    expect(await first).toBe('first');
  });

  it('is not removed by someone who no longer holds it', async () => {
    const home = dir();
    const stopped = new FileReviewStore(home, { staleMs: 40, beatMs: 10_000, waitMs: 500 });
    const live = new FileReviewStore(home, { staleMs: 40, beatMs: 10, waitMs: 500 });
    let overlap = false;
    let holders = 0;
    const work = async (ms: number) => {
      holders += 1;
      if (holders > 2) overlap = true;
      await wait(ms);
      holders -= 1;
    };
    const first = stopped.withLock('p', 'b', () => work(200));
    await wait(80);
    const second = live.withLock('p', 'b', () => work(250));
    await first;
    const lock = path.join(home, 'p', 'b.json.lock');
    expect(fs.existsSync(lock)).toBe(true);
    await second;
    expect(fs.existsSync(lock)).toBe(false);
    expect(overlap).toBe(false);
  });
});
