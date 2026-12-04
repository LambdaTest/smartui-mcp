// A review takes its groups and overview from the build's stored AI summary, and groups the changes itself when there is none.
import { describe, expect, it } from 'vitest';
import type { AISummary, AISummaryStatus } from '../src/smartui/smartui-api.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const at = { project_id: 'p', build_id: BUILD_ID };
const status = (more: Partial<AISummaryStatus> = {}): AISummaryStatus => ({ status: 'generated', reason: null, stored: true, pendingScreenshots: 0, screenshots: 2, changes: 3, likelyBugs: 1, changesByCategory: {}, ...more });
type Change = AISummary['categories'][string][number];
const change = (id: string, title: string, shots: { id: string; boxes: { x: number; y: number; width: number; height: number }[] }[], more: Partial<Change> = {}): Change => ({
  groupId: id, title, description: title, changeType: 'TEXT_CHANGED', elementType: 'text', likelyBug: false, bugSignals: [], action: '', actionId: '', ignoredChanges: [], likelyBugs: [], screenshotCount: shots.length,
  screenshots: shots.map((s) => ({ id: s.id, name: 'Account', browser: 'chrome', viewport: '1280', boxes: s.boxes })),
  ...more,
});
const summary = (categories: AISummary['categories'], more: Partial<AISummary> = {}): AISummary => ({ text: 'Mostly content updates.', riskScore: 50, riskBand: 'medium', classifiedScreenshots: 2, likelyBugScreenshots: 1, totalScreenshots: 2, hiddenChanges: 0, creditsUsed: 30, categories, ...more });
const box = (x: number, y: number, width = 100, height = 20) => ({ x, y, width, height });

// Two screenshots of one page; each has two changed areas, far apart.
function setup() {
  const ctx = testContext();
  const shots = ['ss-1', 'ss-2'].map((id) => screenshot({ id, name: 'Account', browser: id === 'ss-1' ? 'chrome' : 'firefox', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/${id}.png`, baseline: null, diff: null, baselineDiff: null } }));
  ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, name: 'release-42' }));
  ctx.api.screenshots = { build: { id: BUILD_ID, name: 'release-42' }, screenshots: shots };
  for (const shot of shots) ctx.api.setJson(`${BUILD_PREFIX}/diffs/${shot.id}.json`, { capturedDiffs: [box(40, 30), box(40, 400)], baselineDiffs: [] });
  return ctx;
}
const groupsOf = async (ctx: ReturnType<typeof setup>) => {
  const all = [];
  let next = (await ctx.registry.call('smartui_get_review_next', at)) as Awaited<ReturnType<typeof ctx.registry.call>>;
  const first = next;
  const file = await ctx.review.saved('p', BUILD_ID);
  all.push(...(file?.groups ?? []));
  return { first, groups: all };
};

describe('a review of a build with a stored AI summary', () => {
  it('takes its groups and overview from the summary, likely bugs first', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status()];
    ctx.api.aiSummary = { state: 'ready', summary: summary({
      content: [change('ai-1', 'Balance changed', [{ id: 'ss-1', boxes: [box(40, 30)] }, { id: 'ss-2', boxes: [box(40, 30)] }])],
      elements: [change('ai-2', 'Remember me checkbox removed', [{ id: 'ss-1', boxes: [box(40, 400)] }, { id: 'ss-2', boxes: [box(40, 400)] }], { likelyBug: true, bugSignals: ['interactive element removed'] })],
    }) };
    const { first, groups } = await groupsOf(ctx);
    expect(text(first)).toContain('Review started for build release-42, grouped from its AI summary (risk medium, 50 of 100): 0 of 2 change group(s) judged.');
    expect(data(first).grouped_by).toBe('ai_summary');
    expect(data(first).ai_summary).toMatchObject({ state: 'ready', status: 'generated', summary: 'Mostly content updates.', risk_score: 50, risk_band: 'medium', screenshots_with_likely_bugs: 1 });
    expect(groups.map((g) => [g.id, g.kind, g.summary, g.labels])).toEqual([
      ['g1', 'ai_change', 'Remember me checkbox removed', ['bug_candidate']],
      ['g2', 'ai_change', 'Balance changed', ['needs_verdict']],
    ]);
    expect(data(first).next_group).toMatchObject({
      group_id: 'g1',
      kind: 'ai_change',
      ai: { group_id: 'ai-2', category: 'elements', likely_bug: true, bug_signals: ['interactive element removed'] },
      screenshots: [{ screenshot_id: 'ss-1', area_ids: ['a2'] }, { screenshot_id: 'ss-2', area_ids: ['a2'] }],
    });
    expect(data(first).evidence_needed).toEqual({ screenshot_id: 'ss-1', area_ids: ['a2'] });
  });

  it('reads no page data to plan, only the diff areas', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status()];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change('ai-1', 'Balance changed', [{ id: 'ss-1', boxes: [box(40, 30), box(40, 400)] }, { id: 'ss-2', boxes: [box(40, 30), box(40, 400)] }])] }) };
    await ctx.registry.call('smartui_get_review_next', at);
    expect(ctx.api.artefactRequests.filter((key) => key.includes('elementsData'))).toEqual([]);
    expect(ctx.api.aiSummaryRequests).toEqual([{ generate: false }]);
  });

  it('still asks for evidence before a verdict on an AI group', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status()];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change('ai-1', 'Balance changed', [{ id: 'ss-1', boxes: [box(40, 30), box(40, 400)] }])] }) };
    await ctx.registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account', variant: 'chrome' });
    const early = await ctx.registry.call('smartui_submit_review_finding', { ...at, group_id: 'g1', verdict: 'bug', description: 'Balance is wrong' });
    expect(data(early).error.message).toContain('No evidence has been fetched for a1, a2 of screenshot ss-1.');
  });

  it('judges what the summary left out as its own group, so nothing passes unseen', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status()];
    // The AI describes only the top area of each screenshot.
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change('ai-1', 'Balance changed', [{ id: 'ss-1', boxes: [box(40, 30)] }, { id: 'ss-2', boxes: [box(40, 30)] }])] }) };
    const { groups } = await groupsOf(ctx);
    expect(groups.map((g) => [g.kind, g.summary, g.members.map((m) => `${m.screenshotId}:${m.areaIds.join('+')}`)])).toEqual([
      ['ai_change', 'Balance changed', ['ss-1:a1', 'ss-2:a1']],
      ['pixel_change', 'Change in "Account" that the AI summary does not describe', ['ss-1:a2', 'ss-2:a2']],
    ]);
    const finish = await ctx.registry.call('smartui_finish_review', at);
    expect(data(finish).outcome).toBe('needs_person');
    expect(data(finish).changes[0]).toMatchObject({ group_id: 'g1', ai_group_id: 'ai-1' });
  });

  it('groups the screenshots the summary does not cover from their page changes', async () => {
    const ctx = setup();
    ctx.api.screenshots.screenshots.push(screenshot({ id: 'ss-3', name: 'Login', status: 'new' }));
    ctx.api.aiSummaryStatuses = [status()];
    // Only ss-1 is in the summary; ss-2 was not analysed, and ss-3 is new.
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change('ai-1', 'Balance changed', [{ id: 'ss-1', boxes: [box(40, 30), box(40, 400)] }])] }) };
    const { groups } = await groupsOf(ctx);
    expect(groups.map((g) => [g.kind, g.members.map((m) => m.screenshotId)])).toEqual([
      ['ai_change', ['ss-1']],
      ['pixel_change', ['ss-2']],
      ['pixel_change', ['ss-2']],
      ['new_screenshot', ['ss-3']],
    ]);
  });

  it('shows what was already done to a group, the changes rules hid, and the rules', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status()];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change('ai-1', 'Balance changed', [{ id: 'ss-1', boxes: [box(40, 30), box(40, 400)] }], { action: 'approved', actionId: 'act-9' })] }, { hiddenChanges: 1 }) };
    ctx.api.aiHidden = [{ ruleId: 'rule-1', scope: 'group', title: 'Updated time changed', changes: [{ changeId: 'ss-1:4', screenshotId: 'ss-1', screenshotName: 'Account', title: 'Updated time changed' }] }];
    ctx.api.aiRules = [{ ruleId: 'rule-1', scope: 'group', title: 'Updated time changed', category: 'content', changeType: 'TEXT_CHANGED', elementType: 'text', screenshotNames: ['Account'], browser: null, viewport: null, buildId: 'b-old', createdBy: 'qa-user', createdAt: null, status: 'active', actionId: null }];
    const first = await ctx.registry.call('smartui_get_review_next', at);
    expect(data(first).next_group.ai.action_taken).toEqual({ action: 'approved', action_id: 'act-9' });
    expect(data(first).ai_summary.hidden_changes).toEqual([{ change_id: 'ss-1:4', title: 'Updated time changed', screenshot_id: 'ss-1', screenshot: 'Account', hidden_by_rule_id: 'rule-1', rule: 'Updated time changed' }]);
    expect(data(first).ai_summary.ignore_rules[0]).toMatchObject({ rule_id: 'rule-1', created_by: 'qa-user' });
    expect(data(first).ai_summary.ignore_rules_note).toContain('ignore region');
  });

  it('keeps the overview on a resumed review', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status()];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change('ai-1', 'Balance changed', [{ id: 'ss-1', boxes: [box(40, 30), box(40, 400)] }])] }) };
    await ctx.registry.call('smartui_get_review_next', at);
    const resumed = await ctx.registry.call('smartui_get_review_next', at);
    expect(text(resumed)).toContain('Review resumed for build release-42, grouped from its AI summary');
    expect(data(resumed)).toMatchObject({ grouped_by: 'ai_summary', ai_summary: { summary: 'Mostly content updates.', risk_band: 'medium' } });
    expect(ctx.api.aiSummaryStatusReads).toBe(1);
  });
});

describe('a review of a build without an AI summary', () => {
  it('groups the changes itself and says the build has no summary', async () => {
    for (const [state, expected] of [['', 'never-analysed'], ['not-generated', 'not-generated'], ['failed', 'failed']] as const) {
      const ctx = setup();
      ctx.api.aiSummaryStatuses = [status({ status: state, stored: false })];
      const { first, groups } = await groupsOf(ctx);
      expect(data(first).grouped_by).toBe('page_changes');
      expect(data(first).ai_summary).toMatchObject({ state: 'none', status: expected });
      expect(data(first).ai_summary.note).toContain('action generate');
      expect(groups.every((g) => g.kind === 'pixel_change' && g.ai === null)).toBe(true);
      // Reading never makes a summary: that would spend credits.
      expect(ctx.api.aiSummaryRequests).toEqual([]);
    }
  });

  it('groups the changes itself while a summary is still being made', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status({ status: 'inprogress', stored: false, pendingScreenshots: 2 })];
    const first = await ctx.registry.call('smartui_get_review_next', at);
    expect(data(first)).toMatchObject({ grouped_by: 'page_changes', ai_summary: { state: 'processing' } });
  });

  it('is not stopped by a failure to read the summary', async () => {
    const ctx = setup();
    ctx.api.getAISummaryStatus = async () => Promise.reject(new Error('boom'));
    const first = await ctx.registry.call('smartui_get_review_next', at);
    expect(first.isError).toBeUndefined();
    expect(data(first).grouped_by).toBe('page_changes');
    expect(data(first).ai_summary).toBeUndefined();
  });

  it('falls back when the summary has no groups for the screenshots under review', async () => {
    const ctx = setup();
    ctx.api.aiSummaryStatuses = [status()];
    ctx.api.aiSummary = { state: 'ready', summary: summary({ content: [change('ai-1', 'Something elsewhere', [{ id: 'other', boxes: [box(0, 0)] }])] }) };
    const first = await ctx.registry.call('smartui_get_review_next', at);
    expect(data(first).grouped_by).toBe('page_changes');
  });
});

describe('the screenshot AI diff', () => {
  it('gives each change the id an action on it takes', async () => {
    const ctx = setup();
    ctx.api.mappings = [{ browser: 'chrome', resolution: '1280', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [] }];
    ctx.api.aiDiffResults = [{ state: 'ready', diff: { mismatchPercentage: '1.0', changes: [
      { changeId: 'ss-1:0', title: 'Header changed', description: 'Header changed', elementType: 'header', likelyBug: false, hidden: false, box: null },
      { changeId: 'ss-1:1', title: 'Clock', description: 'Clock', elementType: 'text', likelyBug: false, hidden: true, box: null },
      { changeId: 'ss-1:2', title: 'Total overlaps', description: 'Total overlaps', elementType: 'text', likelyBug: true, hidden: false, box: null },
    ] } }];
    const result = await ctx.registry.call('smartui_get_ai_diff', { ...at, screenshot_id: 'ss-1' });
    expect(data(result).changes.map((c: { change_id: string }) => c.change_id)).toEqual(['ss-1:0', 'ss-1:2']);
  });
});
