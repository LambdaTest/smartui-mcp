// The AI summary of a whole build: read for free, made only when asked and confirmed.
import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi, type AISummary, type AISummaryStatus } from '../src/smartui/smartui-api.js';
import type { WriteMode } from '../src/constants/index.js';
import { data, testContext, text } from './helpers/context.js';
import { build, screenshot } from './helpers/fixtures.js';

const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const at = { project_id: 'p', build_id: BUILD_ID };
const gen = { ...at, action: 'generate' };
const status = (more: Partial<AISummaryStatus>): AISummaryStatus => ({ status: 'generated', reason: null, stored: true, pendingScreenshots: 0, screenshots: 4, changes: 9, likelyBugs: 1, changesByCategory: {}, ...more });
const change = (n: number, more: Partial<AISummary['categories'][string][number]> = {}) => ({
  groupId: `g${n}`, title: `Change ${n}`, description: `Change ${n}`, changeType: 'TEXT_CHANGED', elementType: 'header', likelyBug: false, bugSignals: [], action: '', actionId: '', ignoredChanges: [], likelyBugs: [], screenshotCount: 1,
  screenshots: [{ id: `ss-${n}`, name: 'Account', browser: 'chrome', viewport: '1280', boxes: [{ x: 1, y: 2, width: 3, height: 4 }] }],
  ...more,
});
const summary = (categories: AISummary['categories']): AISummary => ({ text: 'Mostly layout shifts.', riskScore: 50, riskBand: 'medium', classifiedScreenshots: 4, likelyBugScreenshots: 1, totalScreenshots: 4, hiddenChanges: 0, creditsUsed: 73.15, categories });

function setup(writes: WriteMode = 'confirm') {
  const ctx = testContext({ writes });
  ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, name: 'release-42' }));
  return ctx;
}

describe('smartui_get_ai_summary', () => {
  it('returns the stored summary of the build', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)], layout: [change(2, { likelyBug: true, bugSignals: ['overlap'], description: 'The total overlaps the footer' })] }) };
    const result = await ctx.registry.call('smartui_get_ai_summary', at);
    expect(text(result)).toContain('Build "release-42": risk medium (50 of 100). 2 group(s) of changes on 4 screenshot(s), 1 flagged as likely bugs.');
    expect(data(result)).toMatchObject({ build_id: BUILD_ID, state: 'ready', status: 'generated', summary: 'Mostly layout shifts.', risk_score: 50, credits_used: 73.15 });
    expect(data(result).groups_by_category.layout[0]).toMatchObject({ group_id: 'g2', likely_bug: true, bug_signals: ['overlap'], description: 'The total overlaps the footer' });
    expect(data(result).groups_by_category.content[0].description).toBeUndefined();
    expect(data(result).groups_by_category.content[0].screenshots[0]).toEqual({ screenshot_id: 'ss-1', name: 'Account', browser: 'chrome', viewport: '1280', boxes: [{ x: 1, y: 2, width: 3, height: 4 }] });
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: false }]);
  });

  it('never asks SmartUI for a summary that is not stored, since asking would make one and spend credits', async () => {
    for (const [state, why] of [['', 'never analysed'], ['not-generated', 'none was made'], ['failed', 'the last attempt failed'], ['insufficient-credits', 'ran out of Visual AI credits']] as const) {
      const ctx = setup();
      ctx.api.aiSummaryStatuses = [status({ status: state, stored: false })];
      const result = await ctx.registry.call('smartui_get_ai_summary', at);
      expect(data(result).state).toBe('none');
      expect(text(result)).toContain(why);
      expect(text(result)).toContain('smartui_ai_summary_action with action generate');
      expect(ctx.api.aiSummaryRequests).toEqual([]);
    }
  });

  it('says a summary is still being made', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status({ status: 'inprogress', stored: false, pendingScreenshots: 3 })];
    const result = await ctx.registry.call('smartui_get_ai_summary', at);
    expect(data(result)).toMatchObject({ state: 'processing', status: 'inprogress' });
    expect(text(result)).toContain('3 screenshot(s) to go');
    expect(ctx.api.aiSummaryRequests).toEqual([]);
  });

  it('cuts a long summary and says how much is left out', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status({})];
    const many = Array.from({ length: 30 }, (_, i) => change(i, { screenshots: Array.from({ length: 8 }, (_, s) => ({ id: `s${s}`, name: 'A', browser: null, viewport: null, boxes: Array.from({ length: 9 }, () => ({ x: 0, y: 0, width: 1, height: 1 })) })) }));
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: many, layout: many }) };
    const out = data(await ctx.registry.call('smartui_get_ai_summary', at));
    expect(out.groups_by_category.content).toHaveLength(30);
    expect(out.groups_by_category.layout).toHaveLength(10);
    expect(out.more_groups).toBe(20);
    expect(out.groups_by_category.content[0].screenshots).toHaveLength(5);
    expect(out.groups_by_category.content[0].screenshots[0]).toMatchObject({ more_boxes: 5 });
    expect(out.groups_by_category.content[0].screenshots[0].boxes).toHaveLength(4);
  });

});

describe('smartui_ai_summary_action generate', () => {
  it('asks first, naming the build and the cost', async () => {
    const ctx = setup('confirm');
    ctx.api.aiSummaryStatuses = [status({ status: 'not-generated', stored: false })];
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_ai_summary_action', gen, { confirm: async (a) => (asked.push(a), 'declined') });
    expect(asked[0]).toBe('Generate the SmartUI Visual AI summary of build "release-42", which analyses every changed screenshot in it. This spends AI credits from the organisation.');
    expect(data(result).error.code).toBe('not_confirmed');
    expect(ctx.api.aiSummaryRequests).toEqual([]);
  });

  it('starts one, waits for it and returns it', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({ status: 'not-generated', stored: false }), status({ status: 'inprogress', stored: false }), status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)] }) };
    const result = await ctx.registry.call('smartui_ai_summary_action', gen);
    expect(data(result)).toMatchObject({ state: 'ready', status: 'generated' });
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: true }, { generate: false }]);
  });

  it('does not ask when a summary is already stored, as nothing would be spent', async () => {
    const ctx = setup('confirm');
    ctx.api.aiSummaryStatuses = [status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)] }) };
    let asked = 0;
    const result = await ctx.registry.call('smartui_ai_summary_action', gen, { confirm: async () => (asked++, 'declined') });
    expect(asked).toBe(0);
    expect(data(result).state).toBe('ready');
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: false }]);
  });

  it('returns a stored summary without starting anything', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({})];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1)] }) };
    await ctx.registry.call('smartui_ai_summary_action', gen);
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: false }]);
  });

  it('says it is still running when the wait ends, and does not start a second run', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({ status: 'inprogress', stored: false, pendingScreenshots: 2 })];
    const result = await ctx.registry.call('smartui_ai_summary_action', gen);
    expect(data(result).state).toBe('processing');
    expect(ctx.api.aiSummaryRequests).toEqual([]);
    expect(ctx.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(40_000);
  });

  it('reports why a run ended with no summary', async () => {
    const ctx = setup('auto');
    ctx.api.aiSummaryStatuses = [status({ status: '', stored: false }), status({ status: 'insufficient-credits', stored: false, reason: 'INSUFFICIENT_CREDITS: 4 screenshots skipped' })];
    const result = await ctx.registry.call('smartui_ai_summary_action', gen);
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

const rule = (more: Record<string, unknown> = {}) => ({ ruleId: 'rule-1', scope: 'group', title: 'Updated time changed', category: 'content', changeType: 'TEXT_CHANGED', elementType: 'text', screenshotNames: ['Account'], browser: null, viewport: null, buildId: 'b-old', createdBy: 'qa-user', createdAt: '2026-12-01 10:00:00', status: 'active', actionId: null, ...more });
const screenshotChange = (n: number, more: Record<string, unknown> = {}) => ({ changeId: `ss-1:${n}`, title: `Change ${n}`, description: `Change ${n}`, category: 'content', elementType: 'text', likelyBug: false, box: { x: 1, y: 2, width: 3, height: 4 }, hiddenByRule: null, action: '', actionId: '', ...more });

function withSummary(writes: WriteMode = 'confirm') {
  const ctx = setup(writes);
  ctx.api.aiSummaryStatuses = [status({})];
  ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1, { title: 'Balance changed', screenshots: [{ id: 'ss-1', name: 'Account', browser: 'chrome', viewport: '1280', boxes: [] }, { id: 'ss-2', name: 'Account', browser: 'firefox', viewport: '1280', boxes: [] }] })] }) };
  return ctx;
}

describe('smartui_get_ai_summary: what was done and what is hidden', () => {
  it('shows the action taken on a group, changes ignored one by one, and the ids to undo them', async () => {
    const ctx = withSummary();
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1, { action: 'approve', actionId: 'act-9', ignoredChanges: [{ changeId: 'ss-1:2', actionId: 'act-3' }], likelyBugs: [{ changeId: 'ss-1:0', title: 'Total overlaps' }] })] }) };
    const group = data(await ctx.registry.call('smartui_get_ai_summary', at)).groups_by_category.content[0];
    expect(group.action_taken).toEqual({ action: 'approve', action_id: 'act-9' });
    expect(group.ignored_changes).toEqual([{ change_id: 'ss-1:2', action_id: 'act-3' }]);
    expect(group.likely_bug_changes).toEqual([{ change_id: 'ss-1:0', title: 'Total overlaps' }]);
  });

  it('lists the changes rules hid in this build and the rules of the project, and says a rule is not a region', async () => {
    const ctx = withSummary();
    ctx.api.aiSummary = { state: 'ready', summary: { ...summary({ content: [change(1)] }), hiddenChanges: 1 } };
    ctx.api.aiHidden = [{ ruleId: 'rule-1', scope: 'group', title: 'Updated time changed', changes: [{ changeId: 'ss-1:4', screenshotId: 'ss-1', screenshotName: 'Account', title: 'Updated time changed' }] }];
    ctx.api.aiRules = [rule()];
    const result = await ctx.registry.call('smartui_get_ai_summary', at);
    expect(text(result)).toContain('1 change(s) hidden by ignore rules');
    expect(data(result).hidden_changes).toEqual([{ change_id: 'ss-1:4', title: 'Updated time changed', screenshot_id: 'ss-1', screenshot: 'Account', hidden_by_rule_id: 'rule-1', rule: 'Updated time changed' }]);
    expect(data(result).ignore_rules[0]).toMatchObject({ rule_id: 'rule-1', scope: 'group', screenshots: ['Account'], created_by: 'qa-user' });
    expect(data(result).ignore_rules_note).toContain('The screenshots are still compared and still need review');
    expect(data(result).ignore_rules_note).toContain('ignore region');
  });

  it('still returns the summary when the rules cannot be listed', async () => {
    const ctx = withSummary();
    ctx.api.listAIIgnoreRules = async () => Promise.reject(new Error('boom'));
    const result = await ctx.registry.call('smartui_get_ai_summary', at);
    expect(data(result)).toMatchObject({ state: 'ready', ignore_rules_unavailable: true });
  });

  it('lists one screenshot\'s changes with their change ids', async () => {
    const ctx = withSummary();
    ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account' })] };
    ctx.api.mappings = [{ browser: 'chrome', resolution: '1280', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [] }];
    ctx.api.aiScreenshotChanges = [screenshotChange(0), screenshotChange(1, { action: 'ignored', actionId: 'act-3' }), screenshotChange(2, { hiddenByRule: 'rule-1' })];
    const result = await ctx.registry.call('smartui_get_ai_summary', { ...at, screenshot_id: 'ss-1' });
    expect(data(result).changes.map((c: { change_id: string }) => c.change_id)).toEqual(['ss-1:0', 'ss-1:1', 'ss-1:2']);
    expect(data(result).changes[1].action_taken).toEqual({ action: 'ignored', action_id: 'act-3' });
    expect(data(result).changes[2].hidden_by_rule).toBe('rule-1');
  });

  it('does not ask SmartUI for a screenshot the summary does not list, since that would analyse it again', async () => {
    const ctx = withSummary();
    ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [screenshot({ id: 'ss-9', name: 'Login' })] };
    const result = await ctx.registry.call('smartui_get_ai_summary', { ...at, screenshot_id: 'ss-9' });
    expect(text(result)).toContain('the AI summary has no changes on this screenshot');
    expect(ctx.api.aiScreenshotChangeRequests).toEqual([]);
  });
});

describe('smartui_ai_summary_action', () => {
  it('approves a group after asking, naming the group, the build and the screenshots', async () => {
    const ctx = withSummary();
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'approve_group', group_id: 'g1' }, { confirm: async (a) => (asked.push(a), 'accepted') });
    expect(asked[0]).toBe('Approve the 2 screenshot(s) of the AI summary group "Balance changed". Their changes are accepted. A screenshot is approved or rejected as a whole, with every change on it, not only this group\'s. Build: "release-42". Screenshots: "Account" (chrome 1280), "Account" (firefox 1280).');
    expect(ctx.api.aiActions).toEqual([{ kind: 'approve', id: 'g1' }]);
    expect(data(result)).toMatchObject({ action: 'approve_group', action_id: 'act-1', screenshot_ids: ['ss-1', 'ss-2'] });
    expect(text(result)).toContain('action undo with action_id act-1');
  });

  it('changes nothing when the user declines', async () => {
    const ctx = withSummary();
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'reject_group', group_id: 'g1' }, { confirm: async () => 'declined' });
    expect(data(result).error.code).toBe('not_confirmed');
    expect(ctx.api.aiActions).toEqual([]);
  });

  it('says in the question that an ignore rule is not an ignore region', async () => {
    const ctx = withSummary();
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'ignore_group', group_id: 'g1' }, { confirm: async (a) => (asked.push(a), 'accepted') });
    expect(asked[0]).toContain('Make an AI ignore rule from the group "Balance changed" (content).');
    expect(asked[0]).toContain('The screenshots are still compared and still need review');
    expect(data(result)).toMatchObject({ rule_id: 'rule-new', action_id: 'act-1' });
    expect(data(result).note).toContain('ignore region');
  });

  it('ignores one change, found by its id on its screenshot', async () => {
    const ctx = withSummary();
    ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account' })] };
    ctx.api.mappings = [{ browser: 'chrome', resolution: '1280', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [] }];
    ctx.api.aiScreenshotChanges = [screenshotChange(0, { title: 'Updated time changed' })];
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'ignore_change', change_id: 'ss-1:0' }, { confirm: async (a) => (asked.push(a), 'accepted') });
    expect(asked[0]).toContain('Make an AI ignore rule from one change, "Updated time changed", on "Account"');
    expect(ctx.api.aiActions).toEqual([{ kind: 'ignore_change', id: 'ss-1:0' }]);
    expect(data(result)).toMatchObject({ rule_id: 'rule-change', action_id: 'act-2' });
    const unknown = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'ignore_change', change_id: 'ss-1:7' }, { confirm: async () => 'accepted' });
    expect(data(unknown).error.code).toBe('not_found');
  });

  it('undoes an action and says what went back', async () => {
    const ctx = withSummary();
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change(1, { title: 'Balance changed', action: 'approve', actionId: 'act-1' })] }) };
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'undo', action_id: 'act-1' }, { confirm: async (a) => (asked.push(a), 'accepted') });
    expect(asked[0]).toContain('Undo the approve of group "Balance changed".');
    expect(text(result)).toContain('1 screenshot(s) went back to changes found; 1 were left because someone changed them since.');
    expect(data(result)).toMatchObject({ reverted_screenshot_ids: ['ss-1'], left_as_they_are: ['ss-2'] });
  });

  it('deletes a rule by id, and refuses one that does not exist before asking', async () => {
    const ctx = withSummary();
    ctx.api.aiRules = [rule()];
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'delete_rule', rule_id: 'rule-1' }, { confirm: async (a) => (asked.push(a), 'accepted') });
    expect(asked[0]).toBe('Delete the AI ignore rule "Updated time changed", made by "qa-user". The changes it hid show again in this build\'s AI summary and in later builds.');
    expect(data(result)).toMatchObject({ rule_id: 'rule-1', changes_shown_again: 3 });
    const missing = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'delete_rule', rule_id: 'nope' }, { confirm: async () => (asked.push('asked'), 'accepted') });
    expect(data(missing).error.code).toBe('not_found');
    expect(asked).toHaveLength(1);
  });

  it('takes exactly the id its action needs, and says which', async () => {
    const ctx = withSummary('auto');
    for (const [input, message] of [
      [{ action: 'approve_group' }, 'action approve_group needs group_id.'],
      [{ action: 'undo', group_id: 'g1' }, 'action undo does not take group_id.'],
      [{ action: 'ignore_change', change_id: 'ss-1:0', group_id: 'g1' }, 'action ignore_change does not take group_id.'],
      [{ action: 'generate', rule_id: 'rule-1' }, 'action generate does not take rule_id.'],
      [{ action: 'delete_rule' }, 'action delete_rule needs rule_id.'],
    ] as const) {
      const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, ...input });
      expect(data(result).error).toMatchObject({ code: 'invalid_input', message });
    }
    expect(ctx.api.aiActions).toEqual([]);
    const unknown = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'approve_group', group_id: 'no-such-group' });
    expect(data(unknown).error).toMatchObject({ code: 'not_found', hint: 'Read the groups and their group_id with smartui_get_ai_summary.' });
  });

  it('says when SmartUI is still applying a group action', async () => {
    const ctx = withSummary('auto');
    ctx.api.aiGroupFinished = false;
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'approve_group', group_id: 'g1' });
    expect(data(result).still_applying).toBe(true);
    expect(text(result)).toContain('still applying it');
  });

  it('is not offered when writes are off, while the read is', async () => {
    const names = setup('off').registry.list().map((tool) => tool.name);
    expect(names).toContain('smartui_get_ai_summary');
    expect(names).not.toContain('smartui_ai_summary_action');
  });
});

describe('the rule and action requests', () => {
  const client = (reply: (url: URL, init?: RequestInit) => Response) => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => reply(new URL(String(url)), init));
    const api = new DesSmartUIApi(new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: fetchImpl as unknown as typeof fetch, sleep: async () => {} }));
    return { api, calls: () => fetchImpl.mock.calls.map((c) => `${(c[1] as RequestInit | undefined)?.method ?? 'GET'} ${new URL(String(c[0])).pathname}${new URL(String(c[0])).search} ${(c[1] as RequestInit | undefined)?.body ?? ''}`.trim()) };
  };

  it('are sent once and in SmartUI\'s shape', async () => {
    const c = client((url) => new Response(JSON.stringify(url.pathname.endsWith('/undo') ? { status: 'undone', reverted: ['a'], skipped: [] } : url.pathname.includes('ignore-rules/') ? { unhidden: 2 } : url.pathname.endsWith('ignore-rules') ? { ruleId: 'r', actionId: 'a', title: 't' } : { actionId: 'a', action: 'approve', screenshots: ['s1'] })));
    expect(await c.api.aiGroupAction({ projectId: 'p', buildId: 'b', groupId: 'g', action: 'approve' })).toEqual({ actionId: 'a', screenshotIds: ['s1'], ruleId: null, finished: true });
    expect(await c.api.aiIgnoreChange('p', 'b', 's1:0')).toMatchObject({ ruleId: 'r', actionId: 'a' });
    expect(await c.api.aiUndoAction('p', 'a')).toEqual({ reverted: ['a'], skipped: [] });
    expect(await c.api.deleteAIIgnoreRule('p', 'r', 'b')).toEqual({ unhidden: 2 });
    expect(c.calls()).toEqual([
      'POST /des-smartui/3.0/classification/group-action {"projectId":"p","buildId":"b","groupId":"g","action":"approve"}',
      'POST /des-smartui/3.0/classification/ignore-rules {"projectId":"p","buildId":"b","scope":"change","changeId":"s1:0"}',
      'POST /des-smartui/3.0/classification/group-action/undo {"projectId":"p","actionId":"a"}',
      'DELETE /des-smartui/3.0/classification/ignore-rules/r?projectId=p&buildId=b',
    ]);
  });

  it('turn a refusal into its own words, read out of the wrapper SmartUI puts around it', async () => {
    const wrapped = JSON.stringify({ statusCode: 409, headers: {}, body: JSON.stringify({ error: 'this group already has an action; undo it first' }) });
    const c = client(() => new Response(wrapped, { status: 409 }));
    await expect(c.api.aiGroupAction({ projectId: 'p', buildId: 'b', groupId: 'g', action: 'reject' })).rejects.toMatchObject({ code: 'invalid_input', message: 'SmartUI did not apply the action: this group already has an action; undo it first' });
    expect(c.calls()).toHaveLength(1);
  });

  it('report a group action SmartUI is still applying, and a rule that is not there', async () => {
    const pending = client(() => new Response(JSON.stringify({ actionId: 'a', action: 'approve', screenshots: ['s1'], status: 'processing' }), { status: 202 }));
    expect((await pending.api.aiGroupAction({ projectId: 'p', buildId: 'b', groupId: 'g', action: 'approve' })).finished).toBe(false);
    expect(await client(() => new Response('{"error":"ignore rule not found"}', { status: 404 })).api.getAIIgnoreRule('p', 'r')).toBeNull();
    expect(await client(() => new Response('{"error":"classification result not found for this screenshot pair"}', { status: 404 })).api.getAIScreenshotChanges('p', 'b', 's', 'base')).toBeNull();
  });

  it('number a screenshot\'s changes as the summary does', async () => {
    const body = { misMatchPercentage: '2.27', paintedBoxes: { currentBoxes: [{ boxId: 'b0', x: 1, y: 2, width: 3, height: 4 }] }, elements: [{ boxId: 'b0', changeId: 's1:0', title: 'Header changed', category: 'content', element_type: 'header' }, { boxId: 'b1', title: 'No id given', hide: true, hiddenByRule: 'rule-1', action: 'ignored', actionId: 'act' }] };
    const changes = await client(() => new Response(JSON.stringify(body))).api.getAIScreenshotChanges('p', 'b', 's1', 'base');
    expect(changes).toMatchObject([{ changeId: 's1:0', box: { x: 1, y: 2, width: 3, height: 4 }, hiddenByRule: null }, { changeId: 's1:1', box: null, hiddenByRule: 'rule-1', action: 'ignored', actionId: 'act' }]);
  });
});
