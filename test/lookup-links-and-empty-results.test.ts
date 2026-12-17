// Finding builds and projects, dashboard links, results that say why they are empty, and reviews that are not lost by accident.
import fs from 'node:fs';
import path from 'node:path';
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

  it('are found by number through their place in the list, however many builds carry the same digits', async () => {
    const ctx = testContext();
    // 800 builds with hex commit ids: a search for "3" would return hundreds of them, newest first, and never reach build 3.
    ctx.api.buildList = Array.from({ length: 800 }, (_, index) => {
      const number = 800 - index;
      return build({ id: `build-${number}`, number, name: `nightly-${number}`, commitId: (number * 2654435761).toString(16) });
    }).filter((b) => b.number !== 411);
    for (const number of [3, 12, 799, 412]) {
      ctx.api.builds.set(`build-${number}`, ctx.api.buildList.find((b) => b.number === number)!);
      ctx.api.screenshotsByBuild.set(`build-${number}`, []);
      expect(data(await ctx.registry.call('smartui_get_build', { project_id: P, build_number: number })).build).toMatchObject({ build_id: `build-${number}`, build_number: number });
    }
    expect(ctx.api.buildSearches).toEqual([]);
    // A number past the newest, and one that was deleted from the middle: the list is read through before saying so.
    for (const number of [4800, 411]) {
      expect(data(await ctx.registry.call('smartui_get_build', { project_id: P, build_number: number })).error).toMatchObject({ code: 'not_found', message: expect.stringContaining(`no build number ${number}`) });
    }
    expect(ctx.api.buildSearches).toEqual([]);
  });

  it('say a number does not exist after a few reads of a list in number order, not after reading it all', async () => {
    const ctx = testContext();
    ctx.api.buildList = Array.from({ length: 6000 }, (_, index) => build({ id: `build-${6000 - index}`, number: 6000 - index })).filter((b) => b.number !== 411);
    let reads = 0;
    const findBuilds = ctx.api.findBuilds.bind(ctx.api);
    ctx.api.findBuilds = async (...args) => ((reads += 1), findBuilds(...args));
    for (const number of [6100, 411]) {
      reads = 0;
      expect(data(await ctx.registry.call('smartui_get_build', { project_id: P, build_number: number })).error.message).toContain(`has no build number ${number}`);
      expect(reads, `build ${number}`).toBeLessThanOrEqual(12);
    }
  });

  it('are found by number when the numbers have gaps, or the list is not in number order', async () => {
    const ctx = testContext();
    // Every other number is missing, as in a project whose builds are deleted by retention.
    const sparse = Array.from({ length: 800 }, (_, index) => 1600 - 2 * index).map((number) => build({ id: `build-${number}`, number, name: `nightly-${number}` }));
    ctx.api.buildList = sparse;
    for (const number of sparse.map((b) => b.number!).filter((_, index) => index % 7 === 0)) {
      ctx.api.builds.set(`build-${number}`, sparse.find((b) => b.number === number)!);
      ctx.api.screenshotsByBuild.set(`build-${number}`, []);
      expect(data(await ctx.registry.call('smartui_get_build', { project_id: P, build_number: number })).build?.build_number, `build ${number}`).toBe(number);
    }
    // An older build listed first: the place of a number says nothing, and the list is read through.
    ctx.api.buildList = [sparse.find((b) => b.number === 10)!, ...sparse.filter((b) => b.number !== 10)];
    for (const number of [600, 6]) {
      ctx.api.builds.set(`build-${number}`, sparse.find((b) => b.number === number)!);
      ctx.api.screenshotsByBuild.set(`build-${number}`, []);
      expect(data(await ctx.registry.call('smartui_get_build', { project_id: P, build_number: number })).build.build_id).toBe(`build-${number}`);
    }
    expect(ctx.api.buildSearches).toEqual([]);
  });

  it('report the same total on a page past the last one', async () => {
    const { registry } = setup();
    expect(data(await registry.call('smartui_get_build', { project_id: P, last: 20, page: 6 })).page).toEqual({ page: 6, limit: 20, total: 47, has_more: false });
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
    const project = (id: string, name: string, baselineStrategy: string) => ({ id, name, platform: 'omni', type: null, category: 'omni', baselineStrategy, buildCount: 1, latestBuildStatus: null, updatedAt: null });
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
    expect(data(created)).toMatchObject({ project: { category: 'omni', baseline_strategy: 'single_baseline' }, requested_category: 'web', category_note: expect.stringContaining('the category omni, not web') });
    expect(text(created)).toContain('Baseline strategy: single_baseline.');
    expect(data(await ctx.registry.call('smartui_create_project', { name: 'Docs', category: 'web', baseline_strategy: 'weekly' })).error.code).toBe('invalid_input');
  });
});

describe('the overall status of a build (QA 9 Dec)', () => {
  it('reports an errored build as error, not as completed', async () => {
    const ctx = testContext();
    ctx.api.latest = build({ id: BID, name: 'hang-C-stalled-then-tunnel-killed', status: 'completed', overallStatus: 'error' });
    ctx.api.screenshots = { build: { id: BID, name: 'hang-C-stalled-then-tunnel-killed' }, screenshots: [] };
    const result = await ctx.registry.call('smartui_get_build', { project_id: P });
    expect(data(result).build).toMatchObject({ overall_status: 'error', status: 'completed' });
    expect(text(result)).toMatch(/^Build \d+ \(error; processing completed\)/);
  });

  it('reads overallStatus from the build response', async () => {
    const { toBuild } = await import('../src/smartui/mappers.js');
    expect(toBuild({ buildId: BID, status: 'completed', overallStatus: 'error' }).overallStatus).toBe('error');
  });
});

describe('links to the dashboard', () => {
  const links = dashboardLinks({ standard: 'https://smartui.example.com', eu: 'https://eu-smartui.example.com' });

  it('open a build by its name, and a screenshot of a unified build by its name and id', () => {
    expect(links.build({ projectId: P, gdpr: false }, 'b3 same as b2')).toBe(`https://smartui.example.com/builds/${P}?searchBuild=b3%20same%20as%20b2`);
    const shot = { id: 'e08ed9fd-7e04-431b-bfba-09c8f9bcb6c8', name: 'Pricing', document: null };
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'omni', gdpr: false }, shot)).toBe(
      `https://smartui.example.com/test/omni/${P}/${BID}/Pricing?pageNo=1&index=0&baseline=false&ssId=e08ed9fd-7e04-431b-bfba-09c8f9bcb6c8&status=null&testStatus=All&search=Pricing`,
    );
    // Encoded once, as the dashboard's own links are (TE-39672 QA): "Broken%2520assets" opened another screenshot.
    const at = { projectId: P, buildId: BID, category: 'omni', gdpr: false };
    expect(links.screenshot(at, { ...shot, name: 'Broken assets' })).toContain(`/${BID}/Broken%20assets?`);
    expect(links.screenshot(at, { ...shot, name: 'Broken assets/a' })).toContain(`/${BID}/Broken%20assets%2Fa?`);
    expect(links.screenshot(at, { ...shot, name: 'Plan #2 (50%)' })).toContain(`/${BID}/Plan%20%232%20(50%25)?`);
    expect(links.screenshot(at, { ...shot, name: 'Broken assets' })).not.toContain('%25');
    // Without a search the viewer reloads its list once the feature flags arrive and falls back to the first screenshot
    // when the name is past the first 12 (QA: Forms/Switch: Default in a 154-name build); with one it loads once.
    const search = (name: string) => new URL(links.screenshot(at, { ...shot, name })!).searchParams.get('search');
    expect(search('Forms/Switch: Default')).toBe('Forms/Switch: Default');
    expect(links.screenshot(at, { ...shot, name: 'Forms/Switch: Default' })).toContain('&search=Forms%2FSwitch%3A%20Default');
    expect(search('Plan #2 (50%)')).toBe('Plan #2 (50%)');
    expect(search('UI')).toBe('UI');
    // Spaces and % at either end are trimmed by the viewer or SmartUI, so the search leaves them out.
    expect(search('  50% off %')).toBe('50% off');
    // Only printable ASCII matches: the longest ASCII part, however short.
    expect(search('Página de inicio')).toBe('gina de inicio');
    expect(search('ログイン Login page')).toBe('Login page');
    expect(search('ab ログイン')).toBe('ab');
    // A search whose base64 holds a + is read by SmartUI as a space and fails: a part of the name without one is used.
    const b64 = (text: string) => Buffer.from(text, 'latin1').toString('base64');
    expect(b64('Tabs > Active')).toContain('+');
    for (const name of ['Tabs > Active', 'Home > Nav', 'Breadcrumb > Item', 'a > b', 'ab~']) {
      const key = search(name)!;
      expect(name).toContain(key);
      expect(b64(key)).not.toContain('+');
    }
    expect(search('Nav > Home')).toBe('Nav > Home');
    // No printable ASCII: the UTF-8 bytes of the name, one character per byte, which SmartUI decodes back to the name.
    const sent = (name: string) => Buffer.from(Buffer.from(search(name)!, 'latin1').toString('base64'), 'base64').toString('utf8');
    for (const name of ['ログイン', 'Главная', '测试页面']) {
      expect(name).toContain(sent(name));
      expect(Buffer.from(search(name)!, 'latin1').toString('base64')).not.toContain('+');
    }
    expect(sent('ログイン')).toBe('ログイン');
    // Only spaces and %: nothing to search for, so no link rather than one to another screenshot.
    expect(links.screenshot(at, { ...shot, name: '% %' })).toBeNull();
  });

  it('open a project with GDPR compliance on in the EU dashboard', () => {
    const shot = { id: 's', name: 'Account', document: null };
    expect(links.build({ projectId: P, gdpr: true }, 'b1')).toBe(`https://eu-smartui.example.com/builds/${P}?searchBuild=b1`);
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'web', gdpr: true }, shot)).toBe(`https://eu-smartui.example.com/test/web/${P}/${BID}/Account?pageNo=1&index=0&baseline=false&ssId=s&status=null&testStatus=All&search=Account`);
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'omni', gdpr: true }, { ...shot, name: 'a.pdf#2', document: { name: 'a.pdf', page: 2 } })).toBe(
      `https://eu-smartui.example.com/test/omni/${P}/${BID}/a.pdf?pageNo=1&index=0&baseline=false&ssId=s&status=null&testStatus=All&search=a.pdf`,
    );
  });

  it('name the project category in the address of a web or app screenshot', () => {
    const shot = { id: 's', name: 'Account', document: null };
    // As the stage dashboard opens a web project's screenshot: /test/web/<project>/<build>/<name>.
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'web', gdpr: false }, shot)).toBe(`https://smartui.example.com/test/web/${P}/${BID}/Account?pageNo=1&index=0&baseline=false&ssId=s&status=null&testStatus=All&search=Account`);
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'app', gdpr: false }, shot)).toContain('/test/app/');
  });

  it('are left out where the address is not known', () => {
    const shot = { id: 's', name: 'Pricing', document: null };
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'pdf', gdpr: false }, shot)).toBeNull();
    expect(links.screenshot({ projectId: P, buildId: BID, category: null, gdpr: false }, shot)).toBeNull();
    // A page of an uploaded PDF in a project of category pdf opens by an id the screenshot list does not carry.
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'pdf', gdpr: false }, { ...shot, document: { name: 'a.pdf', page: 1 } })).toBeNull();
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'web', gdpr: false }, { ...shot, document: { name: 'a.pdf', page: 1 } })).toBeNull();
    expect(dashboardLinks(null).build({ projectId: P, gdpr: false }, 'b1')).toBeNull();
    // A project whose GDPR flag could not be read may belong in either dashboard, so it gets no link.
    expect(links.build({ projectId: P, gdpr: null }, 'b1')).toBeNull();
    expect(links.screenshot({ projectId: P, buildId: BID, category: 'omni', gdpr: null }, shot)).toBeNull();
    expect(dashboardLinks(null).screenshot({ projectId: P, buildId: BID, category: 'omni', gdpr: false }, shot)).toBeNull();
  });

  it('keep a screenshot link for an omni build when the list does not name the project', async () => {
    const ctx = testContext();
    ctx.api.screenshots = { build: { id: BID, name: 'release-42', type: 'omni' }, screenshots: [screenshot({ id: 'ss-1', name: 'Pricing' })] };
    expect(data(await ctx.registry.call('smartui_list_screenshots', at)).screenshots[0].dashboard_url).toContain(`/test/omni/${P}/${BID}/Pricing?`);
  });

  it('open a page of a PDF in an omni project by its document, in a list and in a review result', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID, name: 'statements' }));
    const page = screenshot({ id: 'page-2', name: 'statement.pdf#2', browser: 'statement.pdf', status: 'new', document: { name: 'statement.pdf', page: 2 } });
    ctx.api.screenshots = { build: { id: BID, name: 'statements', type: 'omni', category: 'omni' }, screenshots: [page] };
    // As the stage dashboard opens page 2 of an omni PDF: the document's name in the path, the page's id as ssId.
    const pageUrl = `https://smartui.example.com/test/omni/${P}/${BID}/statement.pdf?pageNo=1&index=0&baseline=false&ssId=page-2&status=null&testStatus=All&search=statement.pdf`;
    expect(data(await ctx.registry.call('smartui_list_screenshots', at)).screenshots[0].dashboard_url).toBe(pageUrl);
    await ctx.registry.call('smartui_get_review_next', at);
    const finished = data(await ctx.registry.call('smartui_finish_review', at));
    expect(finished.changes[0].example_url).toBe(pageUrl);
    expect(finished.build_dashboard_url).toContain('searchBuild=statements');
  });

  it('give a page of a PDF project no viewer link, only the build link', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID, name: 'pdf-run' }));
    const page = screenshot({ id: 'page-1', name: 'pdf1.pdf#1', status: 'new', document: { name: 'pdf1.pdf', page: 1 } });
    ctx.api.screenshots = { build: { id: BID, name: 'pdf-run', type: 'pdf', category: 'pdf' }, screenshots: [page] };
    const listed = data(await ctx.registry.call('smartui_list_screenshots', at));
    expect(listed.screenshots[0].dashboard_url).toBeUndefined();
    expect(listed.build_dashboard_url).toContain('searchBuild=pdf-run');
    await ctx.registry.call('smartui_get_review_next', at);
    expect(data(await ctx.registry.call('smartui_finish_review', at)).changes[0].example_url).toBeUndefined();
  });

  it('come with a build, with each screenshot of a list, and with each change of a review result', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID, name: 'release-42' }));
    const shot = screenshot({ id: 'ss-new', name: 'Pricing', status: 'new' });
    ctx.api.screenshots = { build: { id: BID, name: 'release-42', type: 'smartui-cli', category: 'web' }, screenshots: [shot] };
    const buildUrl = `https://smartui.example.com/builds/${P}?searchBuild=release-42`;
    // A web project's build: the address names the project's category, not the build's type.
    const shotUrl = `https://smartui.example.com/test/web/${P}/${BID}/Pricing?pageNo=1&index=0&baseline=false&ssId=ss-new&status=null&testStatus=All&search=Pricing`;
    expect(data(await ctx.registry.call('smartui_get_build', at)).build.dashboard_url).toBe(buildUrl);
    const listed = data(await ctx.registry.call('smartui_list_screenshots', at));
    expect(listed).toMatchObject({ build_dashboard_url: buildUrl, screenshots: [{ screenshot_id: 'ss-new', dashboard_url: shotUrl }] });
    expect(data(await ctx.registry.call('smartui_get_review_next', at)).next_group).toMatchObject({ group_id: 'g1', example_url: shotUrl });
    const finished = data(await ctx.registry.call('smartui_finish_review', at));
    expect(finished.build_dashboard_url).toBe(buildUrl);
    expect(finished.changes).toMatchObject([{ group_id: 'g1', example_url: shotUrl }]);
  });
});

describe('a result with nothing in it says why', () => {
  it('whole-build decision when no screenshot is waiting, without a question about nothing', async () => {
    // The default mode, with a client that cannot show a question: nothing to change must not end in a confirmation.
    const ctx = testContext({ writes: 'confirm' });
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

  it('is not touched by a review of one page, which has its own groups, findings and result', async () => {
    const { registry } = setup();
    await registry.call('smartui_get_review_next', at);
    await registry.call('smartui_submit_review_finding', judge('g1'));
    const page = { ...at, screenshot_name: 'Account' };
    const started = await registry.call('smartui_get_review_next', page);
    expect(started.isError).toBeFalsy();
    expect(data(started)).toMatchObject({ scope: { screenshot_name: 'Account', variant: null }, progress: { total: 1, reviewed: 0 } });
    expect(text(started)).toContain('Review started for build b2-changes (screenshot "Account" only)');
    // Its group id names the page's review, so the verdict needs nothing else to find it.
    const pageGroup: string = data(started).next_group.group_id;
    expect(pageGroup).toMatch(/^g1-[0-9a-f]{12}$/);
    const judged = await registry.call('smartui_submit_review_finding', judge(pageGroup));
    expect(data(judged)).toMatchObject({ progress: { total: 1, reviewed: 1 }, next_group: null });
    expect(data(await registry.call('smartui_finish_review', page))).toMatchObject({ outcome: 'pass', scope: { screenshot_name: 'Account' }, proposed_actions: { approve_screenshot_ids: ['ss-account'] } });
    // The review of the whole build still holds its one finding and its other group.
    const whole = await registry.call('smartui_get_review_next', at);
    expect(data(whole)).toMatchObject({ scope: { screenshot_name: null }, progress: { total: 2, reviewed: 1 }, next_group: { group_id: 'g2' } });
    expect(data(await registry.call('smartui_finish_review', at)).outcome).toBe('needs_person');
  });

  it('never takes a verdict meant for a page review, since group ids differ between the reviews of a build', async () => {
    const { registry } = setup();
    // In the whole-build review g1 is "Pricing"; the review of "Account" also has a first group.
    await registry.call('smartui_get_review_next', at);
    const page = await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
    await registry.call('smartui_submit_review_finding', judge(data(page).next_group.group_id));
    expect(data(await registry.call('smartui_get_review_next', at)).progress.reviewed).toBe(0);
    expect(data(await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' })).progress.reviewed).toBe(1);
    // An id that belongs to no review of the build is refused, not guessed at.
    expect(data(await registry.call('smartui_submit_review_finding', judge('g1-000000000000'))).error).toMatchObject({ code: 'not_found', message: expect.stringContaining('in no review of build') });
  });

  it('keeps a verdict sent while an evidence read is being noted in the same page review', async () => {
    const { registry } = setup();
    const page = await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
    const group: string = data(page).next_group.group_id;
    // The two arrive together, as an agent sends them; both write the page review's file.
    await Promise.all([
      registry.call('smartui_submit_review_finding', judge(group)),
      registry.call('smartui_get_screenshot_history', { ...at, screenshot_id: 'ss-account' }),
      registry.call('smartui_get_screenshot_history', { ...at, screenshot_id: 'ss-account' }),
    ]);
    expect(data(await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' })).progress.reviewed).toBe(1);
  });

  it('can be the review of a page the whole-build review did not plan', async () => {
    const ctx = testContext({ maxScreenshots: 1 });
    ctx.api.screenshots = { build: { id: BID, name: 'b2-changes' }, screenshots: [screenshot({ id: 'ss-pricing', name: 'Pricing', status: 'new' }), screenshot({ id: 'ss-login', name: 'Login', status: 'new' })] };
    await ctx.registry.call('smartui_get_review_next', at);
    expect(JSON.stringify(data(await ctx.registry.call('smartui_finish_review', at)).needs_person)).toContain('Review them by screenshot_name');
    const login = await ctx.registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Login' });
    expect(data(login)).toMatchObject({ progress: { total: 1, reviewed: 0 }, next_group: { kind: 'new_screenshot', screenshots: [{ screenshot_id: 'ss-login' }] } });
  });

  it('is the one a call means when it names no page and there is only a review of one page', async () => {
    const { registry } = setup();
    const only = await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
    expect(data(await registry.call('smartui_submit_review_finding', judge(data(only).next_group.group_id))).progress).toMatchObject({ total: 1, reviewed: 1 });
    expect(data(await registry.call('smartui_finish_review', at)).scope).toMatchObject({ screenshot_name: 'Account' });
    // With two reviews of the build, the call has to say which.
    await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Pricing' });
    expect(data(await registry.call('smartui_finish_review', at)).error).toMatchObject({ code: 'not_found', hint: expect.stringContaining('screenshot "Account", and one of screenshot "Pricing"') });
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

  // An earlier release kept one review per build under the build's own file name, whatever its scope.
  const legacyPageReview = async (ctx: ReturnType<typeof setup>) => {
    const page = await ctx.registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
    await ctx.registry.call('smartui_submit_review_finding', judge(data(page).next_group.group_id));
    const folder = path.join(ctx.reviewDir, P);
    const scoped = fs.readdirSync(folder).find((name) => /\.[0-9a-f]{12}\.json$/.test(name))!;
    const legacy = JSON.parse(fs.readFileSync(path.join(folder, scoped), 'utf8'));
    legacy.groups[0].id = 'g1';
    fs.writeFileSync(path.join(folder, `${BID}.json`), JSON.stringify(legacy));
    fs.rmSync(path.join(folder, scoped));
    return folder;
  };
  // A new server process, as after an upgrade: what is kept in memory starts empty.
  const restarted = (ctx: ReturnType<typeof setup>) => {
    const fresh = testContext({ writes: 'confirm' });
    fresh.api.screenshots = ctx.api.screenshots;
    fs.rmSync(fresh.reviewDir, { recursive: true, force: true });
    fs.cpSync(ctx.reviewDir, fresh.reviewDir, { recursive: true });
    return fresh;
  };

  it('keeps a page review an earlier release saved under the build\'s own file name, whatever is asked first', async () => {
    for (const first of ['restart', 'page', 'submit', 'finish'] as const) {
      const old = setup('confirm');
      await legacyPageReview(old);
      const ctx = restarted(old);
      const asked: string[] = [];
      const confirm = { confirm: async (action: string) => (asked.push(action), 'accepted' as const) };
      if (first === 'restart') {
        // A restart of the whole build has nothing of its own to discard, so it asks nothing.
        const whole = await ctx.registry.call('smartui_get_review_next', { ...at, restart: true }, confirm);
        expect(data(whole), first).toMatchObject({ scope: { screenshot_name: null }, progress: { total: 2, reviewed: 0 } });
        expect(data(whole).discarded_findings, first).toBeUndefined();
      }
      if (first === 'submit') {
        // The id it had before the upgrade names no review now, and the answer says where to find the right one.
        expect(data(await ctx.registry.call('smartui_submit_review_finding', judge('g1'))).error, first).toMatchObject({ code: 'not_found' });
      }
      if (first === 'finish') expect(data(await ctx.registry.call('smartui_finish_review', { ...at, screenshot_name: 'Account' })).outcome, first).toBe('pass');
      expect(asked, first).toEqual([]);
      const kept = await ctx.registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
      expect(data(kept).progress, first).toMatchObject({ total: 1, reviewed: 1 });
      expect(fs.existsSync(path.join(ctx.reviewDir, P, `${BID}.json`)) ? JSON.parse(fs.readFileSync(path.join(ctx.reviewDir, P, `${BID}.json`), 'utf8')).scope.screenshotName : null, first).toBeNull();
      expect(JSON.stringify(data(await ctx.registry.call('smartui_finish_review', { ...at, screenshot_name: 'Account' })).changes), first).toMatch(/"group_id":"g1-[0-9a-f]{12}"/);
    }
  });

  it('is deleted with the reviews of its pages when the build is cleaned up, and the question counts them all', async () => {
    const { registry } = setup('confirm');
    await registry.call('smartui_get_review_next', at);
    await registry.call('smartui_submit_review_finding', judge('g1'));
    const page = await registry.call('smartui_get_review_next', { ...at, screenshot_name: 'Account' });
    await registry.call('smartui_submit_review_finding', judge(data(page).next_group.group_id));
    const asked: string[] = [];
    const cleaned = await registry.call('smartui_clean_local_files', at, { confirm: async (action) => (asked.push(action), 'accepted') });
    expect(asked[0]).toContain('Delete the 2 saved reviews of build "b2-changes": 2 of 3 change group(s) have findings');
    expect(data(cleaned).deleted).toBe(true);
    expect(data(await registry.call('smartui_finish_review', at)).error.code).toBe('not_found');
    expect(data(await registry.call('smartui_finish_review', { ...at, screenshot_name: 'Account' })).error.code).toBe('not_found');
  });
});
