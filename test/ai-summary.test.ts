// The AI summary of a whole build: read for free, made only when asked and confirmed.
import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi, type AISummary, type AISummaryStatus } from '../src/smartui/smartui-api.js';
import type { WriteMode } from '../src/constants/index.js';
import { data, testContext, text } from './helpers/context.js';
import { build } from './helpers/fixtures.js';

const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const at = { project_id: 'p', build_id: BUILD_ID };
const status = (more: Partial<AISummaryStatus>): AISummaryStatus => ({ status: 'generated', reason: null, stored: true, pendingScreenshots: 0, screenshots: 4, changes: 9, likelyBugs: 1, changesByCategory: {}, ...more });
const change = (n: number, more: Partial<AISummary['categories'][string][number]> = {}) => ({
  groupId: `g${n}`, title: `Change ${n}`, description: `Change ${n}`, changeType: 'TEXT_CHANGED', elementType: 'header', likelyBug: false, bugSignals: [], action: '', screenshotCount: 1,
  screenshots: [{ id: `ss-${n}`, name: 'Account', browser: 'chrome', viewport: '1280', boxes: [{ x: 1, y: 2, width: 3, height: 4 }] }],
  ...more,
});
const summary = (categories: AISummary['categories']): AISummary => ({ text: 'Mostly layout shifts.', riskScore: 50, riskBand: 'medium', classifiedScreenshots: 4, likelyBugScreenshots: 1, totalScreenshots: 4, hiddenChanges: 0, creditsUsed: 73.15, categories });

function setup(writes: WriteMode = 'confirm') {
  const ctx = testContext({ writes });
  ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, name: 'release-42' }));
  return ctx;
}

describe('smartui_get_ai_diff without a screenshot', () => {
  it('returns the stored summary of the build', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)], layout: [change(2, { likelyBug: true, bugSignals: ['overlap'], description: 'The total overlaps the footer' })] }) };
    const result = await ctx.registry.call('smartui_get_ai_diff', at);
    expect(text(result)).toContain('Build "release-42": risk medium (50 of 100). 2 group(s) of changes on 4 screenshot(s), 1 flagged as likely bugs.');
    expect(data(result)).toMatchObject({ build_id: BUILD_ID, state: 'ready', status: 'generated', summary: 'Mostly layout shifts.', risk_score: 50, credits_used: 73.15 });
    expect(data(result).changes_by_category.layout[0]).toMatchObject({ group_id: 'g2', likely_bug: true, bug_signals: ['overlap'], description: 'The total overlaps the footer' });
    expect(data(result).changes_by_category.content[0].description).toBeUndefined();
    expect(data(result).changes_by_category.content[0].screenshots[0]).toEqual({ screenshot_id: 'ss-1', name: 'Account', browser: 'chrome', viewport: '1280', boxes: [{ x: 1, y: 2, width: 3, height: 4 }] });
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: false }]);
  });

  it('never asks SmartUI for a summary that is not stored, since asking would make one and spend credits', async () => {
    for (const [state, why] of [['', 'never analysed'], ['not-generated', 'none was made'], ['failed', 'the last attempt failed'], ['insufficient-credits', 'ran out of Visual AI credits']] as const) {
      const ctx = setup();
      ctx.api.aiSummaryStatuses = [status({ status: state, stored: false })];
      const result = await ctx.registry.call('smartui_get_ai_diff', at);
      expect(data(result).state).toBe('none');
      expect(text(result)).toContain(why);
      expect(text(result)).toContain('smartui_run_ai_diff without screenshot_id');
      expect(ctx.api.aiSummaryRequests).toEqual([]);
    }
  });

  it('says a summary is still being made', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status({ status: 'inprogress', stored: false, pendingScreenshots: 3 })];
    const result = await ctx.registry.call('smartui_get_ai_diff', at);
    expect(data(result)).toMatchObject({ state: 'processing', status: 'inprogress' });
    expect(text(result)).toContain('3 screenshot(s) to go');
    expect(ctx.api.aiSummaryRequests).toEqual([]);
  });

  it('cuts a long summary and says how much is left out', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status({})];
    const many = Array.from({ length: 30 }, (_, i) => change(i, { screenshots: Array.from({ length: 8 }, (_, s) => ({ id: `s${s}`, name: 'A', browser: null, viewport: null, boxes: Array.from({ length: 9 }, () => ({ x: 0, y: 0, width: 1, height: 1 })) })) }));
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: many, layout: many }) };
    const out = data(await ctx.registry.call('smartui_get_ai_diff', at));
    expect(out.changes_by_category.content).toHaveLength(30);
    expect(out.changes_by_category.layout).toHaveLength(10);
    expect(out.more_changes).toBe(20);
    expect(out.changes_by_category.content[0].screenshots).toHaveLength(5);
    expect(out.changes_by_category.content[0].screenshots[0]).toMatchObject({ more_boxes: 5 });
    expect(out.changes_by_category.content[0].screenshots[0].boxes).toHaveLength(4);
  });

  it('still reads one screenshot when given its id', async () => {
    const ctx = setup();
    const result = await ctx.registry.call('smartui_get_ai_diff', { ...at, screenshot_id: 'missing' });
    expect(data(result).error.code).toBe('not_found');
    expect(ctx.api.aiSummaryStatusReads).toBe(0);
  });
});

describe('smartui_run_ai_diff without a screenshot', () => {
  it('asks first, naming the build and the cost', async () => {
    const ctx = setup('confirm');
    ctx.api.aiSummaryStatuses = [status({ status: 'not-generated', stored: false })];
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_run_ai_diff', at, { confirm: async (a) => (asked.push(a), 'declined') });
    expect(asked[0]).toBe('Generate the SmartUI Visual AI summary of build "release-42", which analyses every changed screenshot in it. This spends AI credits from the organisation unless a result is already stored.');
    expect(data(result).error.code).toBe('not_confirmed');
    expect(ctx.api.aiSummaryRequests).toEqual([]);
  });

  it('starts one, waits for it and returns it', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({ status: 'not-generated', stored: false }), status({ status: 'inprogress', stored: false }), status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)] }) };
    const result = await ctx.registry.call('smartui_run_ai_diff', at);
    expect(data(result)).toMatchObject({ state: 'ready', status: 'generated' });
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: true }, { generate: false }]);
  });

  it('does not ask when a summary is already stored, as nothing would be spent', async () => {
    const ctx = setup('confirm');
    ctx.api.aiSummaryStatuses = [status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)] }) };
    let asked = 0;
    const result = await ctx.registry.call('smartui_run_ai_diff', at, { confirm: async () => (asked++, 'declined') });
    expect(asked).toBe(0);
    expect(data(result).state).toBe('ready');
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: false }]);
  });

  it('returns a stored summary without starting anything', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)] }) };
    await ctx.registry.call('smartui_run_ai_diff', at);
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: false }]);
  });

  it('says it is still running when the wait ends, and does not start a second run', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({ status: 'inprogress', stored: false, pendingScreenshots: 2 })];
    const result = await ctx.registry.call('smartui_run_ai_diff', at);
    expect(data(result).state).toBe('processing');
    expect(ctx.api.aiSummaryRequests).toEqual([]);
    expect(ctx.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(40_000);
  });

  it('reports why a run ended with no summary', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({ status: '', stored: false }), status({ status: 'insufficient-credits', stored: false, reason: 'INSUFFICIENT_CREDITS: 4 screenshots skipped' })];
    const result = await ctx.registry.call('smartui_run_ai_diff', at);
    expect(data(result)).toMatchObject({ state: 'none', status: 'insufficient-credits', reason: 'INSUFFICIENT_CREDITS: 4 screenshots skipped' });
  });
});

describe('the summary requests', () => {
  const client = (reply: () => Response) => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request) => reply());
    const api = new DesSmartUIApi(new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }));
    return { api, urls: () => fetchImpl.mock.calls.map((c) => new URL(String(c[0])).search) };
  };

  it('read the status with metadata only, and the summary without generate', async () => {
    const c = client(() => new Response(JSON.stringify({ currentStatus: 'generated', isSummaryPresent: true, totalChanges: 21, totalBugs: 2, screenshotCount: 4, pendingScreenshots: 0, classificationCount: { layout: 11 } })));
    expect(await c.api.getAISummaryStatus('p', 'b')).toMatchObject({ status: 'generated', stored: true, changes: 21, likelyBugs: 2, changesByCategory: { layout: 11 } });
    expect(c.urls()).toEqual(['?projectId=p&buildId=b&metadata=true']);
  });

  it('send generate once, even when the server fails', async () => {
    const c = client(() => new Response('bad gateway', { status: 502 }));
    await expect(c.api.getAISummary('p', 'b', true)).rejects.toMatchObject({ retryable: false });
    expect(c.urls()).toEqual(['?projectId=p&buildId=b&summary=true&generate=true']);
  });

  it("read a summary still being made as processing, and a refusal in SmartUI's own words", async () => {
    expect(await client(() => new Response(JSON.stringify({ status: 'processing', message: 'Visual AI is analysing this build.' }), { status: 202 })).api.getAISummary('p', 'b', true)).toEqual({ state: 'processing' });
    const refused = client(() => new Response(JSON.stringify({ message: 'Visual AI is not enabled for this organisation, so the AI Summary could not be generated.' }), { status: 400 }));
    await expect(refused.api.getAISummary('p', 'b', true)).rejects.toMatchObject({ code: 'invalid_input', message: expect.stringContaining('Visual AI is not enabled for this organisation') });
  });

  it('merge the bug signals of a group and keep its screenshots and boxes', async () => {
    const body = { summary: 'Overall…', riskScore: 50, riskBand: 'medium', classifiedScreenshots: 4, categories: { content: { count: 1, items: [{ groupId: 'g', title: 'Header changed', description: 'Header changed', changeType: 'TEXT_CHANGED', elementType: 'header', screenshotCount: 2, likelyBug: true, bugSignals: ['a'], likelyBugs: [{ title: 'x', bugSignals: ['a', 'b'] }], action: '', screenshots: [{ screenshotId: 's1', screenshotName: 'Account', browser: 'firefox', resolution: '1280', boxes: [{ x: 32, y: 24, width: 200, height: 24 }] }] }] }, colour: { count: 0, items: [] } } };
    const result = await client(() => new Response(JSON.stringify(body))).api.getAISummary('p', 'b', false);
    expect(result).toMatchObject({ state: 'ready', summary: { text: 'Overall…', categories: { content: [{ bugSignals: ['a', 'b'], screenshots: [{ id: 's1', name: 'Account', browser: 'firefox', viewport: '1280' }] }] } } });
    expect(result.state === 'ready' && Object.keys(result.summary.categories)).toEqual(['content']);
  });
});
