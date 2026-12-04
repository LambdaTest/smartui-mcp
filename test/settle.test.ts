import { describe, expect, it } from 'vitest';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const shot = () => screenshot({ id: 'ss-1', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/pricing.png`, baseline: null, diff: null, baselineDiff: null } });
const ref = { project_id: 'p', build_id: BUILD_ID, screenshot_id: 'ss-1' };
const region = { ...ref, region_type: 'ignore', x: 100, y: 100, width: 400, height: 30 };

function setup(strategy: string) {
  const ctx = testContext();
  ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, comparisonStrategy: strategy }));
  ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [shot()] };
  ctx.api.mappings = [{ browser: 'chrome', resolution: '1366', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [] }];
  ctx.api.setJson(shot().artefacts.current!, {});
  return ctx;
}

describe('after a region is saved', () => {
  it('waits for the Smart Ignore comparison and reports its result, not the list\'s', async () => {
    const ctx = setup('smart-ignore');
    ctx.api.comparisonStates = [{ state: 'in_progress' }, { state: 'in_progress' }, { state: 'ready', status: 'approved', mismatchPercentage: 0 }];
    const result = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(ctx.api.comparisonRequests).toHaveLength(3);
    expect(ctx.api.comparisonRequests[0]).toMatchObject({ orgId: 33244476, baselineScreenshotId: 'base-1', currentScreenshotId: 'ss-1', layout: false });
    expect(data(result).screenshot_after).toEqual({ status: 'approved', mismatch_percentage: 0, comparison_settled: true });
    expect(text(result)).toContain('Compared again: the screenshot is now approved at 0% mismatch.');
  });

  it('says changes remain when the new comparison still finds some', async () => {
    const ctx = setup('smart-ignore');
    ctx.api.comparisonStates = [{ state: 'ready', status: 'changes_found', mismatchPercentage: 0.46 }];
    const result = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(text(result)).toContain('now changes found at 0.46% mismatch, so changes remain outside the regions.');
  });

  it('says the status is not final when the comparison outlasts the wait', async () => {
    const ctx = setup('smart-ignore');
    ctx.api.comparisonStates = Array.from({ length: 40 }, () => ({ state: 'in_progress' as const }));
    const result = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(data(result).screenshot_after.comparison_settled).toBe(false);
    expect(text(result)).toContain('its status is not final');
    // Checks are spaced further apart as the wait goes on, and the wait stays under a client's own time limit.
    expect(ctx.api.comparisonRequests.length).toBeLessThanOrEqual(10);
    expect(ctx.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(48_000);
  });

  it('asks the layout comparison for a screenshot taken in layout mode', async () => {
    const ctx = setup('smart-ignore');
    ctx.api.mappings[0]!.ignoreTypes = ['layout'];
    await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(ctx.api.comparisonRequests[0]?.layout).toBe(true);
  });

  it('reads a strict build straight from the list, which is final when the save returns', async () => {
    const ctx = setup('p2p');
    const result = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(ctx.api.comparisonRequests).toEqual([]);
    expect(data(result).screenshot_after).toMatchObject({ status: 'changes_found', comparison_settled: true });
  });
});

describe('saved ignore regions', () => {
  it('take the boxes and page changes inside them out of what is reported', async () => {
    const ctx = setup('smart-ignore');
    ctx.api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 110, y: 105, width: 200, height: 20 }, { x: 600, y: 500, width: 40, height: 20 }] });
    expect(data(await ctx.registry.call('smartui_get_diff_areas', ref)).areas).toHaveLength(2);
    await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    const after = await ctx.registry.call('smartui_get_diff_areas', ref);
    expect(data(after).areas.map((a: { rect: { x: number } }) => a.rect.x)).toEqual([600]);
  });
});
