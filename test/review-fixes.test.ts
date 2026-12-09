// Regressions for the 8 Dec review: silent/wrong account changes, false passes, and unjudgeable reviews.
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import type { Region, ScreenshotMapping } from '../src/domain/regions.js';
import type { Box } from '../src/domain/types.js';
import { ApiError, AppError, ErrorCode } from '../src/errors.js';
import { errorResult, successResult } from '../src/mcp/results.js';
import { parse } from '../src/smartui/parse.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const CURRENT = `${BUILD_PREFIX}/base-screenshots/pricing.png`;

function mapping(regions: Region[]): ScreenshotMapping {
  return { browser: 'chrome', resolution: '1280', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: null, regions };
}
const region = (type: 'ignore' | 'select', rect: Box): Region => ({ id: `r-${type}`, rect, type, raw: {} });

function diffSetup() {
  const ctx = testContext({ writes: 'auto' });
  ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'pricing', artefacts: { current: CURRENT, baseline: null, diff: null, baselineDiff: null } })] };
  // Two diff boxes far apart: a1 at the top, a2 lower down.
  ctx.api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 100, y: 100, width: 120, height: 30 }, { x: 600, y: 500, width: 40, height: 20 }] });
  return ctx;
}
const diffAreas = (ctx: ReturnType<typeof testContext>) => ctx.registry.call('smartui_get_diff_areas', { project_id: 'p', build_id: BID, screenshot_id: 'ss-1' });

describe('#1 approve_and_move acts on an already-approved screenshot', () => {
  it('sends the move instead of treating it as already done', async () => {
    const ctx = testContext({ writes: 'auto' });
    ctx.api.builds.set(BID, build({ id: BID, baselineBuildId: 'base-b' }));
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account', status: 'approved', artefacts: { current: CURRENT, baseline: null, diff: null, baselineDiff: null } })] };
    const result = await ctx.registry.call('smartui_set_screenshot_status', { project_id: 'p', build_id: BID, decision: 'approve_and_move', screenshot_ids: ['ss-1'] });
    expect(ctx.api.updates).toEqual([expect.objectContaining({ activity: 'approve-move', screenshotIds: ['ss-1'] })]);
    expect(data(result).already_in_that_status).toBeUndefined();
    expect(data(result).changed.map((s: { screenshot_id: string }) => s.screenshot_id)).toEqual(['ss-1']);
  });

  it('says, for a whole build, which screenshots were already approved and only moved (QA 9 Dec)', async () => {
    const ctx = testContext({ writes: 'confirm' });
    ctx.api.builds.set(BID, build({ id: BID, baselineBuildId: 'base-b' }));
    const shot = (id: string, status: 'approved' | 'changes_found') => screenshot({ id, name: `Page ${id}`, status, artefacts: { current: CURRENT, baseline: null, diff: null, baselineDiff: null } });
    ctx.api.screenshots = { build: { id: BID, name: 'si2-changes' }, screenshots: [shot('ss-1', 'approved'), shot('ss-2', 'changes_found')] };
    const asked: string[] = [];
    const result = await ctx.registry.call('smartui_set_screenshot_status', { project_id: 'p', build_id: BID, decision: 'approve_and_move', whole_build: true }, { confirm: async (a) => (asked.push(a), 'accepted') });
    expect(asked[0]).toContain('every screenshot still waiting for a decision, and every approved one not yet in the baseline');
    expect(asked[0]).toContain('1 of them are already approved and are only moved to the baseline.');
    expect(asked[0]).not.toContain('already had another decision');
    expect(data(result).already_approved_only_moved).toEqual(['ss-1']);
    expect(text(result)).toContain('1 of them were already approved and were only moved to the baseline.');
  });

  it('does not report an approved screenshot as moved when the move has not completed (review)', async () => {
    const ctx = testContext({ writes: 'auto' });
    ctx.api.builds.set(BID, build({ id: BID, baselineBuildId: 'base-b' }));
    const shot = screenshot({ id: 'ss-1', name: 'Account', status: 'approved', artefacts: { current: CURRENT, baseline: null, diff: null, baselineDiff: null } });
    ctx.api.screenshots = { build: { id: BID, name: 'si2-changes' }, screenshots: [shot] };
    // SmartUI accepts the request, but the screenshot still reads back as approved, not moved.
    ctx.api.movePending = true;
    const result = await ctx.registry.call('smartui_set_screenshot_status', { project_id: 'p', build_id: BID, decision: 'approve_and_move', screenshot_ids: ['ss-1'] });
    expect(data(result).already_approved_only_moved).toBeUndefined();
    expect(text(result)).not.toContain('were only moved');
  });

  it('still treats a moved screenshot as already done', async () => {
    const ctx = testContext({ writes: 'auto' });
    ctx.api.builds.set(BID, build({ id: BID, baselineBuildId: 'base-b' }));
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account', status: 'moved', artefacts: { current: CURRENT, baseline: null, diff: null, baselineDiff: null } })] };
    const result = await ctx.registry.call('smartui_set_screenshot_status', { project_id: 'p', build_id: BID, decision: 'approve_and_move', screenshot_ids: ['ss-1'] });
    expect(ctx.api.updates).toEqual([]);
    expect(data(result).already_in_that_status.map((s: { screenshot_id: string }) => s.screenshot_id)).toEqual(['ss-1']);
  });
});

describe('#2 a write whose response cannot be parsed is not retryable', () => {
  const schema = z.object({ data: z.object({ projectId: z.string() }) });
  it('flags a write parse failure as possibly applied and not retryable', () => {
    try {
      parse(schema, { data: {} }, '/create/project', { write: true });
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).retryable).toBe(false);
      expect((error as ApiError).hint).toContain('may have been applied');
    }
  });

  it('does not mark a parse failure retryable for a read either (the server answered)', () => {
    try {
      parse(schema, { data: {} }, '/projects');
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as ApiError).retryable).toBe(false);
      expect((error as ApiError).hint).toBeUndefined();
    }
  });
});

describe('review scope (#3, #4, #5)', () => {
  it('#5 refuses to plan a review while the build is still running', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID, status: 'running' }));
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account', status: 'new' })] };
    const result = await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: BID });
    expect(text(result)).toContain('is still running');
  });

  it('#4 returns not-found when the scope matches no screenshot', async () => {
    const ctx = testContext();
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account', status: 'new' })] };
    const result = await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: BID, screenshot_name: 'Acount' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('No screenshot');
    expect(text(result)).toContain('Acount');
  });

  it('#3 does not resume a review of one scope for a request of another', async () => {
    const ctx = testContext();
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account', status: 'new' })] };
    const first = await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: BID });
    expect(data(first).created ?? true).not.toBe(false);
    // A request for one page is a review of its own: the review of the whole build is neither resumed for it nor replaced.
    const second = await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: BID, screenshot_name: 'Account' });
    expect(second.isError).toBeFalsy();
    expect(text(second)).toContain('Review started');
    expect(data(second).scope).toEqual({ screenshot_name: 'Account', variant: null });
    const whole = await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: BID });
    expect(text(whole)).toContain('Review resumed');
    expect(data(whole).scope).toEqual({ screenshot_name: null, variant: null });
  });
});

describe('diff areas and regions (#7, #8)', () => {
  it('#7 keeps an area id stable after an earlier area is ignored', async () => {
    const ctx = diffSetup();
    ctx.api.mappings = [mapping([region('ignore', { x: 90, y: 90, width: 200, height: 60 })])];
    const result = await diffAreas(ctx);
    expect(data(result).areas.map((a: { area_id: string }) => a.area_id)).toEqual(['a2']);
  });

  it('#8 drops areas outside a saved select region', async () => {
    const ctx = diffSetup();
    ctx.api.mappings = [mapping([region('select', { x: 90, y: 90, width: 200, height: 60 })])];
    const result = await diffAreas(ctx);
    expect(data(result).areas.map((a: { area_id: string }) => a.area_id)).toEqual(['a1']);
  });

  it('shows both areas when no region is saved', async () => {
    const ctx = diffSetup();
    ctx.api.mappings = [mapping([])];
    const result = await diffAreas(ctx);
    expect(data(result).areas.map((a: { area_id: string }) => a.area_id)).toEqual(['a1', 'a2']);
  });
});

describe('round 2', () => {
  it('#2 reports approve_and_move as not-moved when only the approval landed', async () => {
    const ctx = testContext({ writes: 'auto' });
    ctx.api.movePending = true;
    ctx.api.builds.set(BID, build({ id: BID, baselineBuildId: 'base-b' }));
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account', status: 'changes_found', artefacts: { current: CURRENT, baseline: null, diff: null, baselineDiff: null } })] };
    const result = await ctx.registry.call('smartui_set_screenshot_status', { project_id: 'p', build_id: BID, decision: 'approve_and_move', screenshot_ids: ['ss-1'] });
    expect(data(result).changed).toEqual([]);
    expect(data(result).unchanged.map((s: { screenshot_id: string }) => s.screenshot_id)).toEqual(['ss-1']);
    expect(data(result).incomplete).toContain('move to the baseline has not completed');
  });

  it('#9 refuses approve_group as a bulk change when no confirmation can be shown', async () => {
    const ctx = testContext({ writes: 'confirm' });
    ctx.api.builds.set(BID, build({ id: BID, name: 'release-42' }));
    ctx.api.screenshots = { build: { id: BID, name: 'release-42' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account' })] };
    ctx.api.aiSummaryStatuses = [{ status: 'generated', reason: null, stored: true, pendingScreenshots: 0, screenshots: 1, changes: 1, likelyBugs: 0, changesByCategory: {} }];
    ctx.api.aiSummary = {
      state: 'ready',
      summary: {
        text: 't', riskScore: 10, riskBand: 'low', classifiedScreenshots: 1, likelyBugScreenshots: 0, totalScreenshots: 1, hiddenChanges: 0, creditsUsed: 1,
        categories: {
          content: [{ groupId: 'ai-1', title: 'Balance', description: 'd', changeType: 'TEXT_CHANGED', elementType: 'text', likelyBug: false, bugSignals: [], action: '', actionId: '', ignoredChanges: [], likelyBugs: [], screenshotCount: 1, screenshots: [{ id: 'ss-1', name: 'Account', browser: 'chrome', viewport: '1280', boxes: [] }] }],
        },
      },
    };
    const result = await ctx.registry.call('smartui_ai_summary_action', { project_id: 'p', build_id: BID, action: 'approve_group', group_id: 'ai-1' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('cannot show the user a confirmation');
    expect(ctx.api.updates).toEqual([]);
  });

  it('keeps element ids whole and drops whole items when a result is too big', () => {
    const longId = `/html/body/${'div[1]/'.repeat(30)}span`;
    const areas = Array.from({ length: 3000 }, () => ({ element_id: longId, text: 'x'.repeat(300) }));
    const out = successResult({ summary: 's', data: { areas } }).structuredContent as { areas: { element_id: string }[]; content_cut?: string };
    expect(out.areas.length).toBeLessThan(3000);
    expect(out.areas[0]!.element_id).toBe(longId);
    expect(out.content_cut).toContain('dropped');
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(100_000);
  });

  it('drops from more than one list, and no more items than the size limit needs', () => {
    const item = (i: number) => ({ element_id: `/html/body/div[${i}]`, text: 'x'.repeat(300), boxes: [{ x: i, y: i }] });
    const out = successResult({ summary: 's', data: { areas: Array.from({ length: 2000 }, (_, i) => item(i)), changes: Array.from({ length: 1500 }, (_, i) => item(i)) } }).structuredContent as { areas: unknown[]; changes: unknown[] };
    const size = JSON.stringify(out).length;
    expect(size).toBeLessThanOrEqual(100_000);
    expect(size).toBeGreaterThan(99_000);
    expect(out.areas.length).toBeLessThan(2000);
    expect(out.changes.length).toBeLessThan(1500);
  });

  it('#3 keeps an area that merges a box inside the select region with one outside', async () => {
    const ctx = testContext({ writes: 'auto' });
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'pricing', artefacts: { current: CURRENT, baseline: null, diff: null, baselineDiff: null } })] };
    ctx.api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 100, y: 100, width: 50, height: 20 }, { x: 160, y: 100, width: 40, height: 20 }] });
    ctx.api.mappings = [mapping([region('select', { x: 90, y: 90, width: 80, height: 40 })])];
    const result = await ctx.registry.call('smartui_get_diff_areas', { project_id: 'p', build_id: BID, screenshot_id: 'ss-1' });
    expect(data(result).areas.map((a: { area_id: string }) => a.area_id)).toEqual(['a1']);
  });
});

describe('#10 a refusal that quotes the server carries the data-not-instructions notice', () => {
  it('adds content_notice for a server-quoting AppError, not for a plain one', () => {
    const quoting = errorResult(new AppError(ErrorCode.InvalidInput, 'SmartUI did not apply the action: it already has one', { quotesServer: true }));
    expect(quoting.structuredContent?.content_notice).toBeDefined();
    expect(text(quoting)).toContain('Note:');
    const plain = errorResult(new AppError(ErrorCode.InvalidInput, 'Give exactly one of screenshot_ids or whole_build.'));
    expect(plain.structuredContent?.content_notice).toBeUndefined();
  });
});
