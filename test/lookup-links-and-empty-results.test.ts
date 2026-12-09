// Finding builds and projects, dashboard links, results that say why they are empty, and reviews that are not lost by accident.
import { describe, expect, it } from 'vitest';
import { dashboardLinks } from '../src/domain/dashboard.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const P = '01M989Z7J1KQ9JTY3VR3FX2XBE';
const at = { project_id: P, build_id: BID };

describe('the builds of a project', () => {
  const setup = () => {
    const ctx = testContext();
    // 47 builds, newest first, as a project that has been running for a while has.
    ctx.api.buildList = Array.from({ length: 47 }, (_, index) => {
      const number = 47 - index;
      return build({ id: `build-${number}`, number, name: number === 12 ? 'release-candidate' : `nightly-${number}` });
    });
    return ctx;
  };

  it('are listed page by page with the total, down to the first', async () => {
    const { registry } = setup();
    const first = await registry.call('smartui_get_build', { project_id: P, last: 20 });
    expect(data(first).builds.map((b: { build_number: number }) => b.build_number).slice(0, 2)).toEqual([47, 46]);
    expect(data(first).page).toEqual({ page: 1, limit: 20, total: 47, has_more: true });
    const last = await registry.call('smartui_get_build', { project_id: P, last: 20, page: 3 });
    expect(data(last).builds.map((b: { build_number: number }) => b.build_number)).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(data(last).page).toEqual({ page: 3, limit: 20, total: 47, has_more: false });
    expect(text(last)).toContain('Builds 41 to 47 of 47');
    expect(text(await registry.call('smartui_get_build', { project_id: P, last: 20, page: 9 }))).toContain('No builds on page 9; the project has 47.');
  });

  it('are found by number, though the search also returns builds that only contain the digits', async () => {
    const { api, registry } = setup();
    api.builds.set('build-12', api.buildList.find((b) => b.number === 12)!);
    api.screenshotsByBuild.set('build-12', []);
    const found = await registry.call('smartui_get_build', { project_id: P, build_number: 12 });
    expect(data(found).build).toMatchObject({ build_id: 'build-12', build_number: 12, name: 'release-candidate' });
    expect(api.buildSearches).toEqual(['12']);
    const missing = await registry.call('smartui_get_build', { project_id: P, build_number: 480 });
    expect(data(missing).error).toMatchObject({ code: 'not_found', message: expect.stringContaining('no build number 480') });
  });

  it('are found by exact name, and a name that only comes close says which builds do', async () => {
    const { registry } = setup();
    const found = await registry.call('smartui_get_build', { project_id: P, build_name: 'Release-Candidate' });
    expect(data(found).build.build_id).toBe('build-12');
    const close = await registry.call('smartui_get_build', { project_id: P, build_name: 'nightly-4' });
    expect(data(close).build.build_id).toBe('build-4');
    const none = await registry.call('smartui_get_build', { project_id: P, build_name: 'nightly' });
    expect(data(none).error).toMatchObject({ code: 'not_found', hint: expect.stringContaining('"nightly-47" (#47, build-47)') });
  });

  it('take one way of naming the build at a time, and page only with last', async () => {
    const { registry } = setup();
    expect(data(await registry.call('smartui_get_build', { project_id: P, build_number: 3, build_name: 'x' })).error.code).toBe('invalid_input');
    expect(data(await registry.call('smartui_get_build', { project_id: P, page: 2 })).error).toMatchObject({ code: 'invalid_input', hint: expect.stringContaining('last') });
  });

  it('say that a build is looked up inside its project when the id is not in this one', async () => {
    const { registry } = setup();
    const result = await registry.call('smartui_get_build', { project_id: P, build_id: 'dbc2ae52-1b41-46db-9748-49308993c9b0' });
    expect(data(result).error).toMatchObject({ code: 'not_found', hint: expect.stringContaining('if it belongs to another project, pass that project_id') });
  });
});

describe('the projects of an account', () => {
  it('are found by project id as well as by name, and say their baseline strategy', async () => {
    const ctx = testContext();
    const project = (id: string, name: string, baselineStrategy: string) => ({ id, name, platform: 'omni', type: null, category: 'omni', baselineStrategy, buildCount: 1, latestBuildStatus: null });
    ctx.api.projects = [project(P, 'te27113', 'single_baseline'), project('01M9B3YP3N2YP38Z849CJPDJG2', 'te38581-mcp-created', 'git_branching')];
    const byId = await ctx.registry.call('smartui_list_projects', { search: '01M9B3YP3N2YP38Z849CJPDJG2' });
    expect(data(byId).projects).toMatchObject([{ project_id: '01M9B3YP3N2YP38Z849CJPDJG2', name: 'te38581-mcp-created', baseline_strategy: 'git_branching' }]);
    expect(data(await ctx.registry.call('smartui_list_projects', { search: 'te27113' })).projects).toMatchObject([{ project_id: P, baseline_strategy: 'single_baseline' }]);
    expect(data(await ctx.registry.call('smartui_list_projects', { search: '01M9B3YP3N2YP38Z849CJPDJG9' })).projects).toEqual([]);
  });
});

describe('a new project', () => {
  it('takes the baseline strategy the user chose, and the question says it cannot be changed', async () => {
    const ctx = testContext({ writes: 'confirm' });
    const asked: string[] = [];
    const created = await ctx.registry.call('smartui_create_project', { name: 'Docs', category: 'web', baseline_strategy: 'git_branching' }, { confirm: async (action) => (asked.push(action), 'accepted') });
    expect(asked[0]).toBe('Create a SmartUI web project named "Docs" with the git_branching baseline strategy, which cannot be changed later.');
    expect(ctx.api.createdProjects).toEqual([{ name: 'Docs', category: 'web', baselineStrategy: 'git_branching' }]);
    expect(data(created).project).toMatchObject({ baseline_strategy: 'git_branching', category: 'web' });
    expect(data(created).category_note).toBeUndefined();
  });

  it('says which strategy and category SmartUI gave it when they are not what was asked for', async () => {
    const ctx = testContext();
    ctx.api.createdAs = 'omni';
    const created = await ctx.registry.call('smartui_create_project', { name: 'Docs', category: 'web' });
    expect(data(created)).toMatchObject({ project: { category: 'omni', baseline_strategy: 'single_baseline' }, requested_category: 'web', category_note: expect.stringContaining('omni project, not web') });
    expect(text(created)).toContain('Baseline strategy: single_baseline.');
    expect(data(await ctx.registry.call('smartui_create_project', { name: 'Docs', category: 'web', baseline_strategy: 'weekly' })).error.code).toBe('invalid_input');
  });
});

describe('links to the dashboard', () => {
  const links = dashboardLinks('https://smartui.example.com');

  it('open a build by its name, and a screenshot of a unified build by its name and id', () => {
    expect(links.build(P, 'b3 same as b2')).toBe(`https://smartui.example.com/builds/${P}?searchBuild=b3%20same%20as%20b2`);
    const shot = { id: 'e08ed9fd-7e04-431b-bfba-09c8f9bcb6c8', name: 'Pricing', document: null };
    expect(links.screenshot({ projectId: P, buildId: BID, buildType: 'omni' }, shot)).toBe(
      `https://smartui.example.com/test/omni/${P}/${BID}/Pricing?pageNo=1&index=0&baseline=false&ssId=e08ed9fd-7e04-431b-bfba-09c8f9bcb6c8&status=null&testStatus=All`,
    );
    // The dashboard encodes the name twice, so a space or a slash stays inside one path segment.
    expect(links.screenshot({ projectId: P, buildId: BID, buildType: 'omni' }, { ...shot, name: 'Broken assets/a' })).toContain(`/${BID}/Broken%2520assets%252Fa?`);
  });

  it('are left out where the address is not known', () => {
    const shot = { id: 's', name: 'Pricing', document: null };
    expect(links.screenshot({ projectId: P, buildId: BID, buildType: 'web' }, shot)).toBeNull();
    expect(links.screenshot({ projectId: P, buildId: BID, buildType: 'omni' }, { ...shot, document: { name: 'a.pdf', page: 1 } })).toBeNull();
    expect(dashboardLinks(null).build(P, 'b1')).toBeNull();
    expect(dashboardLinks(null).screenshot({ projectId: P, buildId: BID, buildType: 'omni' }, shot)).toBeNull();
  });

  it('come with a build, with each screenshot of a list, and with each change of a review result', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID, name: 'release-42' }));
    const shot = screenshot({ id: 'ss-new', name: 'Pricing', status: 'new' });
    ctx.api.screenshots = { build: { id: BID, name: 'release-42', type: 'omni' }, screenshots: [shot] };
    const buildUrl = `https://smartui.example.com/builds/${P}?searchBuild=release-42`;
    const shotUrl = `https://smartui.example.com/test/omni/${P}/${BID}/Pricing?pageNo=1&index=0&baseline=false&ssId=ss-new&status=null&testStatus=All`;
    expect(data(await ctx.registry.call('smartui_get_build', at)).build.dashboard_url).toBe(buildUrl);
    const listed = data(await ctx.registry.call('smartui_list_screenshots', at));
    expect(listed).toMatchObject({ build_dashboard_url: buildUrl, screenshots: [{ screenshot_id: 'ss-new', dashboard_url: shotUrl }] });
    await ctx.registry.call('smartui_get_review_next', at);
    const finished = data(await ctx.registry.call('smartui_finish_review', at));
    expect(finished.build_dashboard_url).toBe(buildUrl);
    expect(finished.changes).toMatchObject([{ group_id: 'g1', example_url: shotUrl }]);
  });
});

describe('a result with nothing in it says why', () => {
  it('whole-build decision when no screenshot is waiting', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID, name: 'b1-baseline' }));
    ctx.api.screenshots = { build: { id: BID, name: 'b1-baseline' }, screenshots: ['a', 'b', 'c'].map((id) => screenshot({ id, name: `Page ${id}`, status: id === 'c' ? 'moved' : 'approved' })) };
    const result = await ctx.registry.call('smartui_set_screenshot_status', { ...at, decision: 'approve', whole_build: true });
    expect(text(result)).toContain('No screenshot is waiting for a decision, so nothing was changed: 2 approved, 1 moved.');
    expect(data(result)).toMatchObject({ changed: [], nothing_waiting: { screenshots: 3, by_status: { approved: 2, moved: 1 } } });
    expect(ctx.api.updates).toEqual([]);
    // Named screenshots keep their own account of what was left alone.
    const named = await ctx.registry.call('smartui_set_screenshot_status', { ...at, decision: 'approve', screenshot_ids: ['a'] });
    expect(data(named).nothing_waiting).toBeUndefined();
  });

  it('AI ignore rules of a project that has none', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID }));
    const result = await ctx.registry.call('smartui_ai_summary_action', { ...at, action: 'list_rules' });
    expect(data(result)).toMatchObject({ action: 'list_rules', ignore_rule_count: 0, ignore_rules: [] });
    expect(text(result)).toContain('no AI ignore rules');
  });

  it('crops for a rectangle outside the image, with the size of the image', async () => {
    const ctx = testContext();
    const current = `${BUILD_PREFIX}/base-screenshots/account.png`;
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1', name: 'Account', artefacts: { current, baseline: null, diff: null, baselineDiff: null } })] };
    ctx.api.artefacts.set(current, Buffer.from('image'));
    ctx.cropper.crop = async () => null;
    const result = await ctx.registry.call('smartui_get_crops', { ...at, screenshot_id: 'ss-1', x: 5000, y: 5000, width: 100, height: 100 });
    expect(data(result).error).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('outside the screenshot, which is 1280 x 800 pixels'), hint: expect.stringContaining('0 to 1280 across') });
  });
});

describe('a review in progress', () => {
  const setup = (writes: 'auto' | 'confirm' = 'auto') => {
    const ctx = testContext({ writes });
    ctx.api.screenshots = {
      build: { id: BID, name: 'b2-changes' },
      screenshots: [screenshot({ id: 'ss-pricing', name: 'Pricing', status: 'new' }), screenshot({ id: 'ss-account', name: 'Account', status: 'new' })],
    };
    return ctx;
  };
  const judge = (group: string) => ({ ...at, group_id: group, verdict: 'expected', description: 'New page added', reason: 'the user added this page in PR #12' });

  it('is continued on one page without being discarded', async () => {
    const { registry } = setup();
    await registry.call('smartui_get_review_next', at);
    await registry.call('smartui_submit_review_finding', judge('g1'));
    const part = await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
    expect(part.isError).toBeFalsy();
    expect(data(part)).toMatchObject({ progress: { total: 2, reviewed: 1 }, part: { screenshot_name: 'Account', total: 1, reviewed: 0, remaining: 1 }, next_group: { group_id: 'g2' } });
    expect(text(part)).toContain('continuing it on screenshot "Account"');
    await registry.call('smartui_submit_review_finding', judge('g2'));
    const done = await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
    expect(data(done)).toMatchObject({ part: { reviewed: 1, remaining: 0 }, next_group: null, progress: { reviewed: 2 } });
    // A page with nothing under review says so, since the name may simply be wrong.
    const none = await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Checkout' });
    expect(data(none).part).toMatchObject({ total: 0 });
    expect(text(none)).toContain('No change group of this review is on screenshot "Checkout"');
  });

  it('is not discarded by restart without the user being asked, and the result says what was discarded', async () => {
    const { registry } = setup('confirm');
    await registry.call('smartui_get_review_next', at);
    await registry.call('smartui_submit_review_finding', judge('g1'));
    const asked: string[] = [];
    const declined = await registry.call('smartui_get_review_next', { ...at, restart: true }, { confirm: async (action) => (asked.push(action), 'declined') });
    expect(asked[0]).toBe('Discard the review of build "b2-changes" and plan it again: 1 of 2 change group(s) have findings, and they are removed. Nothing in SmartUI changes.');
    expect(data(declined).error.code).toBe('not_confirmed');
    expect(data(await registry.call('smartui_get_review_next', at)).progress.reviewed).toBe(1);
    const accepted = await registry.call('smartui_get_review_next', { ...at, restart: true }, { confirm: async () => 'accepted' });
    expect(data(accepted)).toMatchObject({ discarded_findings: 1, progress: { reviewed: 0 } });
    expect(text(accepted)).toContain('1 finding(s) of the earlier review were discarded.');
    // A restart with nothing to lose asks nothing.
    const again: string[] = [];
    await registry.call('smartui_get_review_next', { ...at, restart: true }, { confirm: async (action) => (again.push(action), 'accepted') });
    expect(again).toEqual([]);
  });
});
