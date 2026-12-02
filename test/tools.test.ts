import { beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../src/logging/logger.js';
import { ToolRegistry } from '../src/mcp/registry.js';
import { allTools } from '../src/tools/index.js';
import { FakeSmartUIApi } from './helpers/fake-api.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

let api: FakeSmartUIApi;
let registry: ToolRegistry;

beforeEach(() => {
  api = new FakeSmartUIApi();
  registry = new ToolRegistry(allTools, { api, log: silentLogger });
});

const data = (result: { structuredContent?: Record<string, unknown> }) => result.structuredContent as Record<string, any>;

describe('smartui_list_projects', () => {
  it('pages the matching projects', async () => {
    api.projects = Array.from({ length: 3 }, (_, i) => ({
      id: `p${i}`, name: `Checkout ${i}`, platform: 'web', type: null, category: null, buildCount: i, latestBuildStatus: null,
    }));
    const result = await registry.call('smartui_list_projects', { search: 'checkout', limit: 2 });
    expect(result.isError).toBeUndefined();
    expect(data(result).projects).toHaveLength(2);
    expect(data(result).page).toEqual({ page: 1, limit: 2, total: 3, has_more: true });
    expect(result.content[0]?.text).toContain('3 project(s) matching "checkout"');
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
    expect(result.content[0]?.text).toContain('2 need review');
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
    expect(data(result).screenshots.map((s: { ss_id: string }) => s.ss_id)).toEqual(['a']);
  });
});

describe('smartui_get_diff_areas', () => {
  it('reads the diff boxes stored for the screenshot and merges them into areas', async () => {
    api.screenshots = { build: { id: 'b', name: '' }, screenshots: [screenshot({ id: 'ss-1' })] };
    api.diffBoxes.set(`${BUILD_PREFIX}/diffs/ss-1.json`, {
      baseline: [{ x: 1, y: 1, width: 5, height: 5 }],
      current: [
        { x: 100, y: 100, width: 50, height: 20 },
        { x: 160, y: 100, width: 40, height: 20 },
      ],
    });
    const result = await registry.call('smartui_get_diff_areas', { project_id: 'p', build_id: 'b', screenshot_id: 'ss-1' });
    expect(data(result).areas).toEqual([{ area_id: 'a1', rect: { x: 100, y: 100, width: 100, height: 20 }, box_count: 2 }]);
    expect(data(result).baseline_box_count).toBe(1);
  });

  it('says so when no diff boxes are stored', async () => {
    api.screenshots = { build: { id: 'b', name: '' }, screenshots: [screenshot({ id: 'ss-1' })] };
    const result = await registry.call('smartui_get_diff_areas', { project_id: 'p', build_id: 'b', screenshot_id: 'ss-1' });
    expect(data(result).diff_boxes_found).toBe(false);
    expect(result.content[0]?.text).toContain('no diff boxes');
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
