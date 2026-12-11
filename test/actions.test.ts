import { describe, expect, it, vi } from 'vitest';
import { toRegion, typedRegionIdleIn } from '../src/domain/regions.js';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

function withBuild() {
  const ctx = testContext();
  ctx.api.setJson(screenshot().artefacts.current!, {});
  ctx.api.builds.set('b-214', build());
  ctx.api.screenshots = {
    build: { id: 'b-214', name: 'checkout-214' },
    screenshots: [
      screenshot({ id: 'ss-1', status: 'changes_found' }),
      screenshot({ id: 'ss-2', name: 'cart', status: 'new' }),
      screenshot({ id: 'ss-3', name: 'home', status: 'approved' }),
    ],
  };
  ctx.api.mappings = [
    {
      browser: 'chrome',
      resolution: '1366x768',
      page: null,
      documentId: null,
      totalPages: 0,
      ignoreTypes: [],
      currentScreenshotId: 'ss-1',
      baselineScreenshotId: 'base-1',
      regions: [toRegion({ x: 10, y: 20, width: 100, height: 40, type: 'ignore', boxType: 'dosBox', updated: 1 })],
    },
  ];
  return ctx;
}

const target = { project_id: 'p1', build_id: 'b-214' };
const shot = { ...target, screenshot_id: 'ss-1' };

describe('status tools', () => {
  it('approves the given screenshots and reads the status back', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_set_screenshot_status', { decision: 'approve', ...target, screenshot_ids: ['ss-1', 'ss-1'] });
    expect(api.updates).toEqual([
      { activity: 'approve', projectId: 'p1', buildId: 'b-214', baselineBuildId: 'b-213', screenshotIds: ['ss-1'], approver: 'qa-user' },
    ]);
    expect(data(result).changed).toEqual([expect.objectContaining({ screenshot_id: 'ss-1', status: 'approved' })]);
    expect(text(result)).toContain('Approved 1 screenshot(s).');
  });

  it('reports ids that are not in the build and skips the write when none are', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_set_screenshot_status', { decision: 'reject', ...target, screenshot_ids: ['other-build-ss'] });
    expect(api.updates).toEqual([]);
    expect(data(result).not_found).toEqual(['other-build-ss']);
  });

  it('sends a whole build as its open screenshot ids, leaving decided ones alone', async () => {
    const { registry, api } = withBuild();
    await registry.call('smartui_set_screenshot_status', { decision: 'reject', ...target, whole_build: true });
    expect(api.updates[0]).toMatchObject({ activity: 'reject', screenshotIds: ['ss-1', 'ss-2'] });
    expect(api.screenshots.screenshots.find((s) => s.id === 'ss-3')?.status).toBe('approved');
  });

  it('needs exactly one of screenshot_ids and whole_build', async () => {
    const { registry } = withBuild();
    expect((await registry.call('smartui_set_screenshot_status', { decision: 'approve', ...target })).isError).toBe(true);
    expect((await registry.call('smartui_set_screenshot_status', { decision: 'approve', ...target, screenshot_ids: ['ss-1'], whole_build: true })).isError).toBe(true);
  });

  it('reports a write that did not land after re-reading', async () => {
    const { registry, api, sleeps } = withBuild();
    api.applyUpdates = false;
    const result = await registry.call('smartui_set_screenshot_status', { decision: 'approve', ...target, screenshot_ids: ['ss-1'] });
    expect(data(result).changed).toEqual([]);
    expect(data(result).unchanged).toEqual([expect.objectContaining({ screenshot_id: 'ss-1', status: 'changes_found' })]);
    expect(sleeps).toHaveLength(2);
  });

  it('will not move screenshots of a build that has no baseline build', async () => {
    const { registry, api } = withBuild();
    api.builds.set('b-214', build({ baselineBuildId: null }));
    const result = await registry.call('smartui_set_screenshot_status', { decision: 'approve_and_move', ...target, screenshot_ids: ['ss-1'] });
    expect(result.isError).toBe(true);
    expect(api.updates).toEqual([]);
  });
});

describe('region tools', () => {
  it('reads every SmartUI region type as itself, with a floating region\'s content', async () => {
    const { registry, api } = withBuild();
    api.mappings[0]!.regions = [
      toRegion({ x: 10, y: 20, width: 100, height: 40, type: 'ignoreColors' }),
      toRegion({ x: 10, y: 80, width: 100, height: 40, type: 'layout' }),
      toRegion({ x: 0, y: 200, width: 300, height: 120, type: 'floating', floatingRegions: [{ x: 20, y: 220, width: 200, height: 60, type: 'floatingRegion' }] }),
      toRegion({ x: 400, y: 20, width: 50, height: 50, type: 'select' }),
    ];
    const regions = data(await registry.call('smartui_get_screenshot_regions', shot)).regions;
    expect(regions.map((r: { type: string }) => r.type)).toEqual(['ignore_colors', 'layout', 'floating', 'select']);
    expect(regions[0].region_id).toBe('r-ignoreColors-10-20-100x40');
    expect(regions[2].floating_content).toEqual([{ x: 20, y: 220, width: 200, height: 60 }]);
  });

  it('adds an ignore-colours region beside select regions, and says what it ignores', async () => {
    const { registry, api } = withBuild();
    api.mappings[0]!.regions = [toRegion({ x: 400, y: 20, width: 50, height: 50, type: 'select' })];
    api.builds.set('6472f03f-0275-4376-abec-2f163e8e23d1', build({ id: 'b', comparisonStrategy: 'smart-ignore' }));
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore_colors', x: 0, y: 0, width: 600, height: 300 });
    expect(result.isError).toBeFalsy();
    expect(api.savedRegions[0]!.regions[1]).toMatchObject({ type: 'ignoreColors', x: 0, y: 0, width: 600, height: 300 });
    expect(data(result).added).toMatchObject({ region_id: 'r-ignoreColors-0-0-600x300', type: 'ignore_colors' });
    expect(data(result).takes_effect_in_this_build).toBeUndefined();
  });

  it('says an ignore-colours region changes nothing in a strict build, and still saves it for later Smart Ignore builds', async () => {
    const { registry, api } = withBuild();
    // The comparison mode is read for the build the screenshot's files belong to.
    api.builds.set('6472f03f-0275-4376-abec-2f163e8e23d1', build({ id: 'b', comparisonStrategy: 'p2p' }));
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore_colors', x: 0, y: 0, width: 600, height: 300 });
    expect(api.savedRegions).toHaveLength(1);
    expect(data(result).takes_effect_in_this_build).toBe(false);
    expect(text(result)).toContain('This build is compared pixel by pixel (strict)');
    // A plain ignore region works in strict builds too, so it gets no such note.
    const plain = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 700, y: 0, width: 50, height: 50 });
    expect(data(plain).takes_effect_in_this_build).toBeUndefined();
  });

  it('decides from the build\'s stored strategy alone whether a typed region does anything', () => {
    expect(typedRegionIdleIn('ignoreColors', 'smart-ignore')).toBe(false);
    // SmartUI compares a build with no stored strategy pixel by pixel.
    expect(typedRegionIdleIn('floating', null)).toBe(true);
    expect(typedRegionIdleIn('layout', 'p2p')).toBe(true);
    expect(typedRegionIdleIn('ignoreColors', 'layout')).toBe(true);
    // A strategy that could not be read says nothing either way.
    expect(typedRegionIdleIn('ignoreColors', undefined)).toBe(false);
    expect(typedRegionIdleIn('ignore', 'p2p')).toBe(false);
  });

  it('notes a typed region on a layout-mode screenshot only when the build is not Smart Ignore', async () => {
    const { registry, api } = withBuild();
    api.mappings[0]!.ignoreTypes = ['layout'];
    api.builds.set('6472f03f-0275-4376-abec-2f163e8e23d1', build({ id: 'b', comparisonStrategy: 'smart-ignore' }));
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore_colors', x: 0, y: 0, width: 600, height: 300 });
    expect(data(result).takes_effect_in_this_build).toBeUndefined();
  });

  it('refuses any region over half the screenshot, whatever its type, and a floating content box outside the image', async () => {
    const { registry, api } = withBuild();
    const big = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore_colors', x: 0, y: 0, width: 1000, height: 700 });
    expect(text(big)).toContain('more than half of the screenshot');
    const outside = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'floating', x: 1250, y: 10, width: 100, height: 20, float_by: 5 });
    expect(text(outside)).toContain('falls outside the 1280x800 screenshot');
    expect(api.savedRegions).toEqual([]);
  });

  it('still refuses mixing plain ignore and select regions', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'select', x: 0, y: 0, width: 50, height: 60 });
    expect(text(result)).toContain('either ignore or select regions');
    expect(api.savedRegions).toEqual([]);
  });

  it('adds a layout region on a web screenshot taken with its page structure, as the dashboard offers', async () => {
    const { registry, api } = withBuild();
    api.mappings[0]!.testType = 'smartui-cli';
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'layout', x: 0, y: 0, width: 50, height: 60 });
    expect(result.isError).toBeFalsy();
    expect(api.savedRegions[0]!.regions[1]).toMatchObject({ type: 'layout' });
  });

  it('refuses a layout region on a screenshot type without page structure', async () => {
    for (const testType of ['storybook', 'figma-web-sdk', 'v2-upload', 'real-device-app', 'lambdatest-java-app-sdk', 'xcui-real-device']) {
      const { registry, api } = withBuild();
      api.mappings[0]!.testType = testType;
      const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'layout', x: 0, y: 0, width: 50, height: 60 });
      expect(text(result)).toContain(`which SmartUI does not capture for ${testType} screenshots`);
      expect(api.savedRegions).toEqual([]);
    }
  });

  it('saves a floating region as the content grown by float_by, kept inside the image, with the content stored in it', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'floating', x: 5, y: 100, width: 200, height: 40, float_by: 20 });
    expect(api.savedRegions[0]!.regions[1]).toMatchObject({
      type: 'floating', x: 0, y: 80, width: 225, height: 80,
      floatingRegions: [{ x: 5, y: 100, width: 200, height: 40, type: 'floatingRegion', boxType: 'dosBox', parentId: 'r-floating-0-80-225x80' }],
    });
    expect(data(result).added.floating_content).toEqual([{ x: 5, y: 100, width: 200, height: 40 }]);
    const missing = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'floating', x: 5, y: 100, width: 200, height: 40 });
    expect(text(missing)).toContain('needs float_by');
    const stray = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 5, y: 100, width: 20, height: 40, float_by: 5 });
    expect(text(stray)).toContain('float_by is for floating regions only');
  });

  it('lists regions with stable ids, keeping the id it gave a copy re-fitted to another variant', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_get_screenshot_regions', shot);
    expect(data(result).regions).toEqual([{ region_id: 'r-ignore-10-20-100x40', type: 'ignore', rect: { x: 10, y: 20, width: 100, height: 40 } }]);
    api.mappings[0]!.regions = [toRegion({ x: 273, y: 158, width: 420, height: 36, type: 'ignore', id: 'r-ignore-273-158-420x37' })];
    expect(data(await registry.call('smartui_get_screenshot_regions', shot)).regions[0].region_id).toBe('r-ignore-273-158-420x37');
  });

  it('adds a region and sends every existing region back unchanged', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60 });
    const saved = api.savedRegions[0]!;
    expect(saved).toMatchObject({ projectId: 'p1', buildId: 'b-214', screenshotName: 'pricing', resolution: '1366x768', browser: 'chrome', baselineScreenshotId: 'base-1' });
    expect(saved.regions[0]).toEqual({ x: 10, y: 20, width: 100, height: 40, type: 'ignore', boxType: 'dosBox', updated: 1 });
    expect(saved.regions[1]).toMatchObject({ x: 0, y: 0, width: 50, height: 60, type: 'ignore', imgNaturalWidth: 1280, imgNaturalHeight: 800 });
    expect(data(result).added.region_id).toBe('r-ignore-0-0-50x60');
  });

  it('refuses a region that falls outside the image', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 1200, y: 0, width: 100, height: 10 });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('1280x800');
    expect(api.savedRegions).toEqual([]);
  });

  it('removes one region and keeps the rest', async () => {
    const { registry, api } = withBuild();
    await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 1, y: 2, width: 30, height: 40 });
    const result = await registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-10-20-100x40' });
    expect(api.savedRegions[1]?.regions).toEqual([expect.objectContaining({ x: 1, y: 2, width: 30, height: 40 })]);
    expect(data(result).regions).toHaveLength(1);
  });

  it('removes a region saved for every variant from all of them, and one saved for one screenshot only there', async () => {
    const one = withBuild();
    await one.registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-10-20-100x40' });
    expect(one.api.savedRegions[0]?.propagateDeletions).toBe(false);

    const { registry, api } = withBuild();
    api.mappings[0]!.regions = [toRegion({ x: 10, y: 20, width: 100, height: 40, type: 'ignore', applyToAll: true, anchor: { enabled: true } })];
    await registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-10-20-100x40' });
    expect(api.savedRegions[0]).toMatchObject({ regions: [], propagateDeletions: true });
  });

  // Other browsers of the same screenshot: a row in the screenshot list (for its image) and a mapping (for its regions).
  function withBrowsers(...others: [browser: string, id: string, resolution?: string][]) {
    const ctx = withBuild();
    for (const [browser, id, resolution = '1366x768'] of others) {
      ctx.api.screenshots.screenshots.push(screenshot({ id, status: 'changes_found' }));
      ctx.api.mappings.push({ ...ctx.api.mappings[0]!, browser, resolution, currentScreenshotId: id, baselineScreenshotId: `base-${id}`, regions: [] });
    }
    return ctx;
  }

  it('saves a pixel region on every other browser at the same viewport when asked, and reports where it landed', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf'], ['chrome', 'ss-wide', '1920x1080']);
    api.builds.set('b-214', { ...build(), category: 'web' });
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    const saved = api.savedRegions[0]!;
    expect(saved.otherBrowsers).toEqual([
      { browser: 'firefox', currentScreenshotId: 'ss-ff', baselineScreenshotId: 'base-ss-ff' },
      { browser: 'safari', currentScreenshotId: 'ss-sf', baselineScreenshotId: 'base-ss-sf' },
    ]);
    expect(saved.regions[1]).toMatchObject({ applyToAll: true });
    expect(saved.regions[1]).not.toHaveProperty('anchor');
    // Off omni the save itself carries the scope, as the dashboard's "apply to all" does.
    expect(saved.propagateDeletions).toBe(true);
    expect(data(result).also_saved_on).toEqual(['firefox', 'safari']);
    expect(text(result)).toContain('Also saved on firefox, safari');
  });

  it('does not report a browser as saved when SmartUI did not keep the region there', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    api.dropOtherBrowsers = true;
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(data(result).also_saved_on).toBeUndefined();
    expect(data(result).not_saved_on).toEqual(['firefox']);
    expect(text(result)).toContain('not there when read back');
  });

  it('keeps the save scope off on omni projects (the fixture build), where SmartUI reads it from the region', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(api.savedRegions[0]!.propagateDeletions).toBe(false);
    expect(api.savedRegions[0]!.regions[1]).toMatchObject({ applyToAll: true });
  });

  it('leaves out a browser the region does not fit or already covers, and says why', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    api.mappings[1]!.regions = [toRegion({ x: 0, y: 0, width: 50, height: 60, type: 'ignore' })];
    const asked = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(api.savedRegions[0]!.otherBrowsers?.map((b) => b.browser)).toEqual(['safari']);
    expect(data(asked).not_sent_to).toEqual([{ browser: 'firefox', reason: 'a ignore region already covers this place (r-ignore-0-0-50x60)' }]);
  });

  it('never sends back the regions SmartUI adds from ignoreDOM or the project settings, and will not remove them', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    api.builds.set('b-214', { ...build(), category: 'web' });
    api.mappings[0]!.regions.push(
      toRegion({ x: 300, y: 120, width: 200, height: 40, type: 'ignore', boxType: 'domBox' }),
      toRegion({ x: 0, y: 700, width: 400, height: 30, type: 'ignore', boxType: 'projectBox' }),
    );
    await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(api.savedRegions[0]!.regions.map((r) => r['boxType'] ?? 'new')).toEqual(['dosBox', 'new']);

    // SmartUI adds them again on every read; the fake keeps only what was saved, so the removal runs on a fresh build.
    const fresh = withBuild();
    fresh.api.mappings[0]!.regions.push(toRegion({ x: 300, y: 120, width: 200, height: 40, type: 'ignore', boxType: 'domBox' }));
    const removal = await fresh.registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-300-120-200x40' });
    expect(text(removal)).toContain("comes from the test code's ignoreDOM or selectDOM snapshot options");
    expect(fresh.api.savedRegions).toEqual([]);
  });

  it('removes a stored copy of a test-code region and says the test-code region still covers that place', async () => {
    const { registry, api } = withBuild();
    api.mappings[0]!.regions = [toRegion({ x: 0, y: 120, width: 600, height: 90, type: 'ignore', boxType: 'dosBox' }), toRegion({ x: 0, y: 120, width: 600, height: 90, type: 'ignore', boxType: 'domBox' })];
    const save = api.saveRegions.bind(api);
    // SmartUI adds the test-code region again on the read after the save.
    api.saveRegions = async (request) => {
      const report = await save(request);
      api.mappings[0]!.regions.push(toRegion({ x: 0, y: 120, width: 600, height: 90, type: 'ignore', boxType: 'domBox' }));
      return report;
    };
    const result = await registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-0-120-600x90' });
    expect(result.isError).toBeFalsy();
    expect(api.savedRegions[0]!.regions).toEqual([]);
    expect(text(result)).toContain('A region from the test code (ignoreDOM or selectDOM) still covers the same place');
  });

  it('leaves out a browser whose image cannot be read, and saves on the rest', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    api.builds.set('b-214', { ...build(), category: 'web' });
    api.screenshots.screenshots = api.screenshots.screenshots.filter((x) => x.id !== 'ss-ff');
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(data(result).also_saved_on).toEqual(['safari']);
    expect(data(result).not_sent_to).toEqual([{ browser: 'firefox', reason: 'its image could not be read' }]);
  });

  it('on omni, leaves out a browser with no baseline when the screenshot holds an anchored region', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    api.mappings[0]!.regions = [toRegion({ x: 400, y: 400, width: 60, height: 60, type: 'ignore', anchor: { enabled: true } })];
    api.mappings[2]!.baselineScreenshotId = null;
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(api.savedRegions[0]!.otherBrowsers?.map((b) => b.browser)).toEqual(['firefox']);
    expect(data(result).not_sent_to).toEqual([{ browser: 'safari', reason: 'it has no baseline yet' }]);
  });

  it('refuses all_browsers when SmartUI would pick the browsers itself and one of them cannot take the region', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    // An anchored region on the screenshot makes SmartUI send a save to every browser with a baseline, whatever is named.
    api.mappings[0]!.regions = [toRegion({ x: 400, y: 400, width: 60, height: 60, type: 'ignore', anchor: { enabled: true } })];
    api.mappings[1]!.regions = [toRegion({ x: 1, y: 0, width: 50, height: 60, type: 'ignore' })];
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('firefox cannot take it (a ignore region already covers this place');
    expect(text(result)).toContain('Leave all_browsers out');
    expect(api.savedRegions).toEqual([]);
  });

  it('does not refuse when the edited screenshot has no baseline, as SmartUI then writes only the browsers named', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    api.mappings[0]!.regions = [toRegion({ x: 400, y: 400, width: 60, height: 60, type: 'ignore', anchor: { enabled: true } })];
    api.mappings[0]!.baselineScreenshotId = null;
    api.mappings[1]!.regions = [toRegion({ x: 1, y: 0, width: 50, height: 60, type: 'ignore' })];
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(result.isError).toBeFalsy();
    expect(api.savedRegions[0]!.otherBrowsers?.map((b) => b.browser)).toEqual(['safari']);
    expect(data(result).not_sent_to).toEqual([{ browser: 'firefox', reason: 'a ignore region already covers this place (r-ignore-1-0-50x60)' }]);
  });

  it('does not refuse when another browser already holds the very same region', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    api.mappings[0]!.regions = [toRegion({ x: 400, y: 400, width: 60, height: 60, type: 'ignore', anchor: { enabled: true } })];
    api.mappings[1]!.regions = [toRegion({ x: 0, y: 0, width: 50, height: 60, type: 'ignore' })];
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(result.isError).toBeFalsy();
    expect(data(result).also_saved_on).toEqual(['safari']);
    expect(data(result).not_sent_to).toEqual([{ browser: 'firefox', reason: 'a ignore region already covers this place (r-ignore-0-0-50x60)' }]);
  });

  it('reports a browser it left out as saved when SmartUI put the region there anyway', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    api.mappings[0]!.regions = [toRegion({ x: 400, y: 400, width: 60, height: 60, type: 'ignore', anchor: { enabled: true } })];
    api.mappings[2]!.baselineScreenshotId = null;
    const save = api.saveRegions.bind(api);
    api.saveRegions = async (request) => {
      const report = await save(request);
      api.mappings[2]!.regions = [toRegion(request.regions.at(-1) as never)];
      return report;
    };
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(data(result).also_saved_on).toEqual(['firefox', 'safari']);
    expect(data(result).not_sent_to).toBeUndefined();
  });

  it('makes edits of the same screenshot name wait for each other, across browsers', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    api.builds.set('b-214', { ...build(), category: 'web' });
    api.mappings[0]!.regions = [];
    let inFlight = 0;
    let most = 0;
    const save = api.saveRegions.bind(api);
    api.saveRegions = async (request) => {
      most = Math.max(most, ++inFlight);
      await new Promise((done) => setTimeout(done, 20));
      const report = await save(request);
      inFlight--;
      return report;
    };
    await Promise.all([
      registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true }),
      registry.call('smartui_edit_region', { action: 'add', ...target, screenshot_id: 'ss-ff', region_type: 'ignore', x: 300, y: 300, width: 40, height: 40 }),
    ]);
    expect(most).toBe(1);
    // Firefox keeps both: the region saved for every browser from chrome, and its own.
    expect(api.mappings[1]!.regions.map((r) => r.id).sort()).toEqual(['r-ignore-0-0-50x60', 'r-ignore-300-300-40x40']);
  });

  it('removes the stored copy when a test-code region with the same id is listed first', async () => {
    const { registry, api } = withBuild();
    api.mappings[0]!.regions = [toRegion({ x: 0, y: 120, width: 600, height: 90, type: 'ignore', boxType: 'domBox' }), toRegion({ x: 0, y: 120, width: 600, height: 90, type: 'ignore', boxType: 'dosBox', applyToAll: true })];
    const result = await registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-0-120-600x90' });
    expect(result.isError).toBeFalsy();
    expect(api.savedRegions[0]).toMatchObject({ regions: [], propagateDeletions: true });
  });

  it('invalidates the stored diff files of every variant it is told a save reached', async () => {
    const { context } = testContext({ keptFiles: true });
    const invalidated: string[] = [];
    const store = (context.evidence as unknown as { deps: { artefacts: { invalidate(key: string): Promise<void> } } }).deps.artefacts;
    const invalidate = store.invalidate.bind(store);
    store.invalidate = async (key) => {
      invalidated.push(key);
      return invalidate(key);
    };
    await context.evidence.forgetRegions('b-214', screenshot({ id: 'ss-1' }), ['ss-ff']);
    expect(invalidated.filter((key) => key.includes('/ss-1.')).length).toBeGreaterThan(0);
    expect(invalidated.filter((key) => key.includes('/ss-ff.')).length).toBeGreaterThan(0);
  });

  it('stops an edit whose screenshot cannot be looked up, instead of running it outside the lock', async () => {
    const { registry, context, api } = withBuild();
    context.evidence.findScreenshot = async () => {
      throw new Error('network down');
    };
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60 });
    expect(result.isError).toBe(true);
    expect(api.savedRegions).toEqual([]);
  });

  it('drops what it holds for the other browsers a save reached, not only for the one edited', async () => {
    const { registry, context } = withBrowsers(['firefox', 'ss-ff'], ['safari', 'ss-sf']);
    const forgotten: string[][] = [];
    const forget = context.evidence.forgetRegions.bind(context.evidence);
    context.evidence.forgetRegions = async (buildId, screenshot, alsoIds = []) => {
      forgotten.push([...alsoIds]);
      return forget(buildId, screenshot, alsoIds);
    };
    await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(forgotten[0]).toEqual(['ss-ff', 'ss-sf']);
    expect(forgotten.at(-1)).toEqual(expect.arrayContaining(['ss-1', 'ss-ff', 'ss-sf']));
  });

  it('leaves the other browsers\' own saved-for-all regions alone when adding one for every browser', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    api.builds.set('b-214', { ...build(), category: 'web' });
    // Firefox holds a saved-for-all region chrome never got; SmartUI removes only what was on the edited screenshot.
    api.mappings[1]!.regions = [toRegion({ x: 500, y: 500, width: 40, height: 40, type: 'ignore', applyToAll: true })];
    await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(api.savedRegions[0]!.regions.map((r) => r['id'] ?? 'stored')).toContain('r-ignore-0-0-50x60');
    expect(api.mappings[1]!.regions.map((r) => r.id).sort()).toEqual(['r-ignore-0-0-50x60', 'r-ignore-500-500-40x40']);
  });

  it('keeps a pixel region on one browser by default', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60 });
    expect(api.savedRegions[0]!.otherBrowsers).toBeUndefined();
    expect(api.savedRegions[0]!.regions[1]).toMatchObject({ applyToAll: false });
  });

  it('refuses all_browsers with no other browser at the viewport, or when another browser holds the other region type', async () => {
    const alone = withBuild();
    const none = await alone.registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(text(none)).toContain('No other browser of "pricing" at 1366x768 can take this region');
    expect(alone.api.savedRegions).toEqual([]);

    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    api.mappings[1]!.regions = [toRegion({ x: 5, y: 5, width: 40, height: 40, type: 'select' })];
    const mixed = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', x: 0, y: 0, width: 50, height: 60, all_browsers: true });
    expect(text(mixed)).toContain('firefox has select regions');
    expect(api.savedRegions).toEqual([]);
  });

  it('saves only to the browsers the user was asked about', async () => {
    const { context, api } = withBrowsers(['firefox', 'ss-ff']);
    await expect(
      context.actions.addRegion({ projectId: 'p1', buildId: 'b-214', screenshotId: 'ss-1' }, { rect: { x: 0, y: 0, width: 50, height: 60 } }, 'ignore', { allBrowsers: true, expectedBrowsers: ['ss-ff', 'ss-late'] }),
    ).rejects.toThrow('changed after the question was asked');
    expect(api.savedRegions).toEqual([]);
  });

  it('removes a pixel region saved for every browser from the other browsers at the viewport too, and says where it stayed', async () => {
    const { registry, api } = withBrowsers(['firefox', 'ss-ff']);
    api.mappings[0]!.regions = [toRegion({ x: 10, y: 20, width: 100, height: 40, type: 'ignore', applyToAll: true })];
    api.mappings[1]!.regions = [toRegion({ x: 10, y: 20, width: 100, height: 40, type: 'ignore', applyToAll: true })];
    const result = await registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-10-20-100x40' });
    expect(api.savedRegions[0]).toMatchObject({ regions: [], propagateDeletions: true, otherBrowsers: [{ browser: 'firefox', currentScreenshotId: 'ss-ff', baselineScreenshotId: 'base-ss-ff' }] });
    expect(data(result).still_on).toBeUndefined();

    const kept = withBrowsers(['firefox', 'ss-ff']);
    kept.api.dropOtherBrowsers = true;
    kept.api.mappings[0]!.regions = [toRegion({ x: 10, y: 20, width: 100, height: 40, type: 'ignore', applyToAll: true })];
    kept.api.mappings[1]!.regions = [toRegion({ x: 10, y: 20, width: 100, height: 40, type: 'ignore', applyToAll: true })];
    const left = await kept.registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-10-20-100x40' });
    expect(data(left).still_on).toEqual(['firefox']);
  });

  it('checks access with SmartUI itself, never from a project list it already holds', async () => {
    let requests = 0;
    const fetchImpl = vi.fn(async () => {
      requests++;
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const http = new HttpClient({ baseUrl: 'https://api.lambdatest.com', authorization: () => basicAuthorization('u', 'k'), log: { debug() {}, info() {}, warn() {}, error() {} } as never, fetchImpl });
    const api = new DesSmartUIApi(http);
    await api.listProjects();
    await api.listProjects();
    expect(requests).toBe(1);
    await api.verifyAccess();
    await api.verifyAccess();
    expect(requests).toBe(3);
  });

  it('sends one screenshot pair per browser, with only this screenshot marked as the one edited', async () => {
    const calls: { body: unknown }[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: JSON.parse(String(init?.body)) });
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const http = new HttpClient({ baseUrl: 'https://api.lambdatest.com', authorization: () => basicAuthorization('u', 'k'), log: { debug() {}, info() {}, warn() {}, error() {} } as never, fetchImpl });
    await new DesSmartUIApi(http).saveRegions({
      projectId: 'p1', projectCategory: 'web', buildId: 'b-214', screenshotName: 'pricing', resolution: '1366x768', browser: 'chrome',
      currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [], propagateDeletions: false,
      otherBrowsers: [{ browser: 'firefox', currentScreenshotId: 'ss-ff', baselineScreenshotId: null }],
    });
    expect((calls[0]!.body as { tobeComparedScreenshotids: unknown }).tobeComparedScreenshotids).toEqual([
      { configuration: 'chrome', tobeComparedScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', isActive: true },
      { configuration: 'firefox', tobeComparedScreenshotId: 'ss-ff', baselineScreenshotId: '', isActive: false },
    ]);
  });

  it('refuses to remove a region that is not there, without saving', async () => {
    const { registry, api } = withBuild();
    const result = await registry.call('smartui_edit_region', { action: 'remove', ...shot, region_id: 'r-ignore-0-0-1x1' });
    expect(result.isError).toBe(true);
    expect(api.savedRegions).toEqual([]);
  });
});

describe('element regions', () => {
  const withPage = () => {
    const ctx = withBuild();
    ctx.api.mappings[0]!.regions = [];
    ctx.api.setJson(`${BUILD_PREFIX}/elementsData/pricing.json`, {
      version: 1,
      capture: { rect: { x: 0, y: 0, width: 1280, height: 800 } },
      elements: [{ elementId: '/html/body/div[2]', tagName: 'DIV', id: 'balance', classes: ['price'], textContent: '$870', box: { x: 10.4, y: 20, width: 99.2, height: 30 } }],
    });
    return ctx;
  };

  it('anchors a region to an element on an omni project', async () => {
    const { registry, api } = withPage();
    const result = await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', element_id: '/html/body/div[2]' });
    expect(api.savedRegions[0]?.regions[0]).toMatchObject({
      x: 10, y: 20, width: 100, height: 30, applyToAll: true, anchor: { enabled: true, searchArea: 50 },
    });
    expect(data(result).anchored).toBe(true);
  });

  it('saves a plain rectangle for an element elsewhere', async () => {
    const { registry, api } = withPage();
    api.builds.set('b-214', build({ category: 'web' }));
    await registry.call('smartui_edit_region', { action: 'add', ...shot, region_type: 'ignore', element_id: '/html/body/div[2]' });
    expect(api.savedRegions[0]?.regions[0]).toMatchObject({ x: 10, y: 20, applyToAll: false });
    expect(api.savedRegions[0]?.regions[0]).not.toHaveProperty('anchor');
  });

  it('names what each action is missing, and an element that is not on the screenshot', async () => {
    const { registry } = withPage();
    const call = async (input: Record<string, unknown>) => text(await registry.call('smartui_edit_region', { ...shot, ...input }));
    expect(await call({ action: 'remove' })).toContain('action remove needs region_id');
    expect(await call({ action: 'add', x: 1, y: 1, width: 5, height: 5 })).toContain('action add needs region_type');
    expect(await call({ action: 'add', region_type: 'ignore' })).toContain('Give either element_id, or all of x, y, width and height');
    expect(await call({ action: 'add', region_type: 'ignore', element_id: '/html/body/div[2]', x: 1, y: 1, width: 5, height: 5 })).toContain('Give either element_id, or all of x, y, width and height');
    expect(await call({ action: 'add', region_type: 'ignore', x: 1, y: 1, width: 5, height: 5, region_id: 'r-ignore-1-1-5x5' })).toContain('region_id is for action remove');
    expect(await call({ action: 'add', region_type: 'ignore', element_id: '/html/body/nope' })).toContain('is not on this screenshot');
  });

  it('proposes a code change with the selector when SmartUI cannot anchor', async () => {
    const { registry, api } = withPage();
    api.builds.set('b-214', build({ category: 'web' }));
    api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 12, y: 22, width: 80, height: 20 }] });
    api.setJson('org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/elementsData/pricing.json', {
      elements: [{ elementId: '/html/body/div[2]', tagName: 'DIV', id: 'balance', classes: ['price'], textContent: '$350', box: { x: 10, y: 20, width: 100, height: 30 } }],
    });
    api.screenshots.screenshots[0]!.artefacts.baseline = 'org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/base-screenshots/pricing.png';
    const result = await registry.call('smartui_propose_regions', shot);
    expect(data(result).anchoring_available).toBe(false);
    expect(data(result).proposals).toEqual([
      expect.objectContaining({ method: 'code_change', snapshot_options: { ignoreDOM: { id: ['balance'] } }, element: expect.objectContaining({ text: '$870' }) }),
    ]);
    expect(api.savedRegions).toEqual([]);
  });
});

describe('AI diff tools', () => {
  const ready = {
    state: 'ready' as const,
    diff: {
      mismatchPercentage: '2.27',
      changes: [
        { changeId: 'ss-1:0', title: 'Header moved', description: 'The header moved down 8px', elementType: 'header', likelyBug: true, hidden: false, box: { x: 0, y: 0, width: 10, height: 10 } },
        { changeId: 'ss-1:1', title: 'Clock', description: 'Time changed', elementType: 'text', likelyBug: false, hidden: true, box: null },
      ],
    },
  };

  it('reads a stored diff without computing, and hides ignored changes', async () => {
    const { registry, api } = withBuild();
    api.aiDiffResults = [ready];
    const result = await registry.call('smartui_get_ai_diff', shot);
    expect(api.aiDiffRequests[0]).toMatchObject({ orgId: 33244476, baselineScreenshotId: 'base-1', currentScreenshotId: 'ss-1', compute: false });
    expect(data(result).changes).toEqual([expect.objectContaining({ change_id: 'ss-1:0', title: 'Header moved', likely_bug: true })]);
  });

  it('runs a diff and polls while it is processing', async () => {
    const { registry, api, sleeps } = withBuild();
    api.aiDiffResults = [{ state: 'processing' }, { state: 'processing' }, ready];
    const result = await registry.call('smartui_run_ai_diff', shot);
    expect(api.aiDiffRequests.map((r) => r.compute)).toEqual([true, false, false]);
    expect(sleeps).toHaveLength(2);
    expect(data(result).state).toBe('ready');
  });

  it('says so when there is no baseline to compare with', async () => {
    const { registry, api } = withBuild();
    api.mappings[0]!.baselineScreenshotId = null;
    expect((await registry.call('smartui_get_ai_diff', shot)).isError).toBe(true);
    expect(api.aiDiffRequests).toEqual([]);
  });
});

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined;

function apiWith(route: Route) {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return route(url, init) ?? new Response('not found', { status: 404 });
  });
  const http = new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl, sleep: async () => {} });
  return { api: new DesSmartUIApi(http), calls };
}

const json = (body: unknown) => new Response(JSON.stringify(body));
const bodyOf = (init: RequestInit | undefined) => JSON.parse(String(init?.body));

describe('DesSmartUIApi writes', () => {
  it('creates a project and never maps the token or access key it echoes', async () => {
    const { api, calls } = apiWith(() => json({ data: { projectId: 'p9', name: 'Docs', projectCategory: 'web', platform: 'web', token: 'creator-key', projectToken: 'tok' } }));
    const project = await api.createProject({ name: 'Docs', category: 'web' });
    expect(bodyOf(calls[0]?.init)).toEqual({ name: 'Docs', projectCategory: 'web', platform: 'web' });
    expect(project).toEqual({ id: 'p9', name: 'Docs', category: 'web', platform: 'web', baselineStrategy: null });
    await api.createProject({ name: 'Docs 2', category: 'web', baselineStrategy: 'git_branching' });
    expect(bodyOf(calls[1]?.init)).toEqual({ name: 'Docs 2', projectCategory: 'web', platform: 'web', baselineStrategy: 'git_branching' });
    expect(JSON.stringify(project)).not.toMatch(/creator-key|tok/);
  });

  it('sends approvals with approveScreenshots and the Approved status', async () => {
    const { api, calls } = apiWith(() => json({ message: 'ok' }));
    await api.updateScreenshots({ activity: 'approve-move', projectId: 'p1', buildId: 'b1', baselineBuildId: 'b0', screenshotIds: ['s1'], approver: 'qa' });
    expect(calls[0]?.init?.method).toBe('PUT');
    expect(bodyOf(calls[0]?.init)).toMatchObject({ screenshots: ['s1'], approveScreenshots: ['s1'], status: 'Approved', activity: 'approve-move', baselineBuildId: 'b0' });
  });

  it('saves regions for one screenshot, not every browser', async () => {
    const { api, calls } = apiWith(() => json({}));
    await api.saveRegions({
      projectId: 'p1',
      projectCategory: 'web',
      buildId: 'b1',
      screenshotName: 'home',
      resolution: '1366x768',
      browser: 'chrome',
      currentScreenshotId: 's1',
      baselineScreenshotId: null,
      regions: [{ x: 1 }],
      propagateDeletions: false,
    });
    expect(bodyOf(calls[0]?.init)).toMatchObject({
      applyToAllPages: false,
      rectangles: [{ x: 1 }],
      tobeComparedScreenshotids: [{ configuration: 'chrome', tobeComparedScreenshotId: 's1', baselineScreenshotId: '', isActive: true }],
    });
  });

  it('reads regions from testinfo for the named screenshot only', async () => {
    const { api, calls } = apiWith(() =>
      json({
        data: {
          Screenshots: [
            {
              screenshotname: 'Account',
              Images: [
                { browserName: 'chrome', screenshotMapping: [{ resolution: '1366x768', tobeComparedScreenshotData: { screenshotId: 's1', rectangles: [{ x: 1, y: 2, width: 3, height: 4, type: 'ignore' }] }, baselineScreenshotData: { screenshotId: 'b1' } }] },
                { browserName: 'safari', screenshotMapping: [{ resolution: '1366x768', tobeComparedScreenshotData: null }] },
              ],
            },
          ],
        },
      }),
    );
    const mappings = await api.getScreenshotMappings('p1', 'b1', 'Account');
    // DES decodes the raw query string, so the padding must not arrive as %3D.
    expect(calls[0]?.url.search).toContain('screenshotName=QWNjb3VudA==');
    expect(mappings).toEqual([
      { browser: 'chrome', resolution: '1366x768', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 's1', testType: null, baselineScreenshotId: 'b1', regions: [expect.objectContaining({ id: 'r-ignore-1-2-3x4' })] },
    ]);
  });

  it('maps an AI diff, joining each change to its painted box', async () => {
    const { api } = apiWith(() =>
      json({
        misMatchPercentage: '2.27',
        paintedBoxes: { currentBoxes: [{ boxId: 'current-1-modified', x: 1, y: 2, width: 3, height: 4 }] },
        elements: [{ boxId: 'current-1-modified', title: 'Logo', description: 'Logo changed', element_type: 'img', likelyBug: true }],
      }),
    );
    const result = await api.getAIDiff({ orgId: 1, projectId: 'p', buildId: 'b', screenshotName: 'n', baselineScreenshotId: 'x', currentScreenshotId: 'y', currentScreenshotUrl: 'u', compute: false });
    expect(result).toEqual({
      state: 'ready',
      diff: { mismatchPercentage: '2.27', changes: [{ changeId: 'y:0', title: 'Logo', description: 'Logo changed', elementType: 'img', likelyBug: true, hidden: false, box: { x: 1, y: 2, width: 3, height: 4 } }] },
    });
  });
});

describe('ApiError', () => {
  it('keeps a 403 apart from a bad key', async () => {
    const { ApiError, ErrorCode } = await import('../src/errors.js');
    expect(new ApiError('no', { status: 403, path: '/x' })).toMatchObject({ code: ErrorCode.Forbidden });
    expect(new ApiError('no', { status: 401, path: '/x' })).toMatchObject({ code: ErrorCode.Auth });
  });
});
