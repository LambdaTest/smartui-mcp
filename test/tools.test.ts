import { beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '../src/domain/types.js';
import type { ToolRegistry } from '../src/mcp/registry.js';
import { data, testContext, text } from './helpers/context.js';
import type { FakeSmartUIApi } from './helpers/fake-api.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

let api: FakeSmartUIApi;
let registry: ToolRegistry;

beforeEach(() => {
  ({ api, registry } = testContext());
});

describe('smartui_list_projects', () => {
  const project = (id: string, updatedAt: string | null): Project => ({
    id, name: `Checkout ${id}`, platform: 'web', type: null, category: null, baselineStrategy: 'single_baseline', buildCount: 1, latestBuildStatus: null, updatedAt,
  });
  const ids = (result: Awaited<ReturnType<ToolRegistry['call']>>) => data(result).projects.map((p: { project_id: string }) => p.project_id);

  it('pages the matching projects', async () => {
    api.projects = Array.from({ length: 3 }, (_, i) => project(`p${i}`, null));
    const result = await registry.call('smartui_list_projects', { search: 'checkout', limit: 2 });
    expect(result.isError).toBeUndefined();
    expect(data(result).projects).toHaveLength(2);
    expect(data(result).page).toEqual({ page: 1, limit: 2, total: 3, has_more: true });
    expect(text(result)).toContain('3 project(s) matching "checkout"');
  });

  it('lists the most recently updated first and shows when each was updated', async () => {
    api.projects = [project('old', '2026-01-05T10:00:00Z'), project('newest', '2026-12-16T10:32:45Z'), project('middle', '2026-07-17T12:42:49Z')];
    const result = await registry.call('smartui_list_projects', {});
    expect(ids(result)).toEqual(['newest', 'middle', 'old']);
    expect(data(result).projects[0]).toMatchObject({ project_id: 'newest', updated_at: '2026-12-16T10:32:45Z' });
  });

  it('puts projects with no update time last and keeps SmartUI\'s order among ties', async () => {
    api.projects = [project('none-a', null), project('tie-a', '2026-12-01T00:00:00Z'), project('bad', 'not a date'), project('tie-b', '2026-12-01T00:00:00Z'), project('latest', '2026-12-02T00:00:00Z'), project('none-b', null)];
    expect(ids(await registry.call('smartui_list_projects', {}))).toEqual(['latest', 'tie-a', 'tie-b', 'none-a', 'bad', 'none-b']);
  });

  it('sorts the whole list before cutting it into pages', async () => {
    // SmartUI's order is by creation here, so a page cut before sorting would hold the wrong projects.
    api.projects = Array.from({ length: 5 }, (_, i) => project(`p${i}`, `2026-12-0${i + 1}T00:00:00Z`));
    const first = await registry.call('smartui_list_projects', { limit: 2 });
    const second = await registry.call('smartui_list_projects', { limit: 2, page: 2 });
    const last = await registry.call('smartui_list_projects', { limit: 2, page: 3 });
    expect([ids(first), ids(second), ids(last)]).toEqual([['p4', 'p3'], ['p2', 'p1'], ['p0']]);
    expect(data(second).page).toEqual({ page: 2, limit: 2, total: 5, has_more: true });
    expect(data(last).page).toEqual({ page: 3, limit: 2, total: 5, has_more: false });
  });

  it('says when SmartUI\'s list could only be read in part, and does not claim its last page is the end', async () => {
    api.projects = Array.from({ length: 3 }, (_, i) => project(`p${i}`, `2026-12-0${i + 1}T00:00:00Z`));
    api.projectsComplete = false;
    api.projectsTotal = 2464;
    const first = await registry.call('smartui_list_projects', { limit: 2 });
    expect(data(first)).toMatchObject({ complete: false, total_in_account: 2464, page: { total: 3, has_more: true } });
    expect(text(first)).toContain('Only part of the list could be read (3 of 2464 in the account)');
    const last = await registry.call('smartui_list_projects', { limit: 2, page: 2 });
    expect(data(last).page).toEqual({ page: 2, limit: 2, total: 3, has_more: null });
  });

  it('does not call a project id missing when the list it was looked for in is incomplete', async () => {
    api.projects = [{ ...project('01M9B3YP3N2YP38Z849CJPDJG2', '2026-12-01T00:00:00Z'), name: 'checkout' }];
    api.projectsComplete = false;
    const missing = await registry.call('smartui_list_projects', { search: '01M9B3YP3N2YP38Z849CJPDJG9' });
    expect(data(missing)).toMatchObject({ projects: [], complete: false });
    expect(text(missing)).toContain('may still exist');
    const found = await registry.call('smartui_list_projects', { search: '01M9B3YP3N2YP38Z849CJPDJG2' });
    expect(data(found).complete).toBeUndefined();
    expect(data(found).page.has_more).toBe(false);
  });
});

describe('smartui_get_build', () => {
  it('returns the latest build with status counts when build_id is left out', async () => {
    api.latest = build();
    api.screenshots = {
      build: { id: 'b-214', name: '' },
      screenshots: [screenshot(), screenshot({ id: 'ss-2', status: 'approved' }), screenshot({ id: 'ss-3', status: 'new' })],
    };
    const result = await registry.call('smartui_get_build', { project_id: 'p1' });
    expect(data(result).build.build_id).toBe('b-214');
    expect(data(result).screenshot_status_counts).toMatchObject({ changes_found: 1, approved: 1, new: 1 });
    expect(text(result)).toContain('2 need review');
  });

  it('reports a missing build as not found', async () => {
    const result = await registry.call('smartui_get_build', { project_id: 'p1', build_id: 'nope' });
    expect(result.isError).toBe(true);
    expect(data(result).error.code).toBe('not_found');
  });
});

describe('smartui_list_screenshots', () => {
  it('filters by status, name and variant', async () => {
    api.screenshots = {
      build: { id: 'b', name: '' },
      screenshots: [
        screenshot({ id: 'a', name: 'Pricing', viewport: '1366' }),
        screenshot({ id: 'b', name: 'Pricing', viewport: '390' }),
        screenshot({ id: 'c', name: 'Login', status: 'approved' }),
      ],
    };
    const result = await registry.call('smartui_list_screenshots', { project_id: 'p', build_id: 'b', name: 'pric', viewport: '1366' });
    expect(data(result).screenshots.map((s: { screenshot_id: string }) => s.screenshot_id)).toEqual(['a']);
  });

  it('lists the latest build when build_id is left out, naming the build it used, or says there are no builds', async () => {
    api.latest = build({ id: 'b-7', number: 7 });
    api.screenshots = { build: { id: 'b-7', name: '' }, screenshots: [screenshot({ id: 'ss-1' })] };
    const result = await registry.call('smartui_list_screenshots', { project_id: 'p' });
    expect(data(result).build_id).toBe('b-7');
    expect(data(result).screenshots[0].screenshot_id).toBe('ss-1');
    expect(data(result).screenshots[0].ss_id).toBeUndefined();
    expect(text(result)).toContain('Latest build 7 (build_id b-7)');
    api.latest = null;
    expect(data(await registry.call('smartui_list_screenshots', { project_id: 'p' })).error).toMatchObject({ code: 'not_found', message: 'Project p has no builds.' });
  });
});

describe('smartui_get_diff_areas', () => {
  it('reads the diff boxes stored for the screenshot and merges them into areas', async () => {
    api.screenshots = { build: { id: 'b', name: '' }, screenshots: [screenshot({ id: 'ss-1' })] };
    api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, {
      baselineDiffs: [{ x: 1, y: 1, width: 5, height: 5 }],
      capturedDiffs: [
        { x: 100, y: 100, width: 50, height: 20 },
        { x: 160, y: 100, width: 40, height: 20 },
      ],
    });
    const result = await registry.call('smartui_get_diff_areas', { project_id: 'p', build_id: 'b', screenshot_id: 'ss-1' });
    expect(data(result).areas).toEqual([
      { area_id: 'a1', rect: { x: 1, y: 1, width: 5, height: 5 }, side: 'baseline', box_count: 1 },
      { area_id: 'a2', rect: { x: 100, y: 100, width: 100, height: 20 }, side: 'current', box_count: 2 },
    ]);
    expect(data(result).baseline_box_count).toBe(1);
  });

  it('says so when no diff boxes are stored', async () => {
    api.screenshots = { build: { id: 'b', name: '' }, screenshots: [screenshot({ id: 'ss-1' })] };
    const result = await registry.call('smartui_get_diff_areas', { project_id: 'p', build_id: 'b', screenshot_id: 'ss-1' });
    expect(data(result).diff_boxes_found).toBe(false);
    expect(text(result)).toContain('no diff boxes');
  });

  it('points to the list tool when the screenshot is not in the build', async () => {
    const result = await registry.call('smartui_get_diff_areas', { project_id: 'p', build_id: 'b', screenshot_id: 'missing' });
    expect(data(result).error).toMatchObject({ code: 'not_found', hint: expect.stringContaining('smartui_list_screenshots') });
  });
});

describe('registry input handling', () => {
  it('rejects ids that could reach other endpoints', async () => {
    const result = await registry.call('smartui_get_build', { project_id: '../org/concurrency?x=' });
    expect(result.isError).toBe(true);
    expect(data(result).error.code).toBe('invalid_input');
  });

  it('rejects unknown arguments and unknown tools', async () => {
    expect((await registry.call('smartui_list_projects', { action: 'delete' })).isError).toBe(true);
    expect((await registry.call('smartui_delete_everything', {})).isError).toBe(true);
  });
});
