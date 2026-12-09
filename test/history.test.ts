import { describe, expect, it } from 'vitest';
import { summarise, type ElementValue } from '../src/services/history-service.js';
import { data, testContext, text } from './helpers/context.js';
import { build, screenshot } from './helpers/fixtures.js';

const ORG = 'org-33244476/01M700VD3XV0JH674JMVBE22MS';
const BALANCE = '/html/body/main/div[2]/div[1]';
const TITLE = '/html/body/main/h1';

// One Account screenshot per build, newest first. Each entry is [balance text, title text]; null title means the element is absent.
function setup(perBuild: [string, string | null][], options: { branchOf?: (n: number) => string; skip?: number[]; noPageData?: number[] } = {}) {
  const ctx = testContext();
  const builds = perBuild.map((_, i) => {
    const number = perBuild.length - i;
    return build({ id: `b-${number}`, number, name: `release-${number}`, branch: options.branchOf?.(number) ?? 'main', baselineBuildId: `b-${number - 1}` });
  });
  ctx.api.buildList = builds;
  builds.forEach((b, i) => {
    ctx.api.builds.set(b.id, b);
    const [balance, title] = perBuild[i]!;
    const image = `${ORG}/${b.id}/base-screenshots/account.png`;
    const baselineImage = builds[i + 1] ? `${ORG}/${builds[i + 1]!.id}/base-screenshots/account.png` : null;
    const shot = screenshot({ id: `ss-${b.number}`, name: 'Account', artefacts: { current: image, baseline: baselineImage, diff: null, baselineDiff: null } });
    ctx.api.screenshotsByBuild.set(b.id, options.skip?.includes(b.number!) ? [] : [shot, screenshot({ id: `login-${b.number}`, name: 'Login' })]);
    if (options.noPageData?.includes(b.number!)) return;
    const elements = [
      { elementId: BALANCE, tagName: 'DIV', id: 'balance', textContent: balance, box: { x: 300, y: 200, width: 120, height: 30 } },
      ...(title === null ? [] : [{ elementId: TITLE, tagName: 'H1', textContent: title, box: { x: 300, y: 100, width: 300, height: 40 } }]),
    ];
    ctx.api.setJson(`${ORG}/${b.id}/elementsData/account.json`, { version: 1, capture: { rect: { x: 0, y: 0, width: 1280, height: 900 } }, elements });
    ctx.api.setJson(`${ORG}/${b.id}/diffs/ss-${b.number}.json`, { baselineDiffs: [], capturedDiffs: [{ x: 300, y: 200, width: 120, height: 30 }, { x: 300, y: 100, width: 300, height: 40 }] });
  });
  const newest = builds[0]!;
  const call = (extra: Record<string, unknown> = {}) => ctx.registry.call('smartui_get_screenshot_history', { project_id: 'p', build_id: newest.id, screenshot_id: `ss-${newest.number}`, ...extra });
  return { ctx, call };
}

const element = (result: Awaited<ReturnType<ReturnType<typeof setup>['call']>>, id: string) => data(result).elements.find((e: { element_id: string }) => e.element_id === id);

describe('smartui_get_screenshot_history', () => {
  it('tells a value that differs in every build from one that changed only in this build', async () => {
    const { call } = setup([
      ['$410', 'Account settings'],
      ['$870', 'Profile settings'],
      ['$350', 'Profile settings'],
      ['$120', 'Profile settings'],
    ]);
    const result = await call();
    expect(data(result).elements_from).toBe('changed_in_this_build');
    expect(element(result, BALANCE)).toMatchObject({
      pattern: 'changes_every_build',
      reading: expect.stringContaining('3 of 3 build-to-build comparison(s) differ'),
      values: [
        { build_number: 4, state: 'present', text: '$410' },
        { build_number: 3, state: 'present', text: '$870' },
        { build_number: 2, state: 'present', text: '$350' },
        { build_number: 1, state: 'present', text: '$120' },
      ],
    });
    expect(element(result, TITLE)).toMatchObject({ pattern: 'new_in_this_build', reading: expect.stringContaining('1 of 3') });
    expect(text(result)).toContain('3 earlier build(s) looked at, 3 with this screenshot.');
  });

  it('gives status and mismatch per build, newest first, with this build marked', async () => {
    const { call } = setup([['$1', 'A'], ['$2', 'A'], ['$3', 'A']]);
    const builds = data(await call()).builds;
    expect(builds.map((b: { build_number: number }) => b.build_number)).toEqual([3, 2, 1]);
    expect(builds[0]).toMatchObject({ this_build: true, in_build: true, screenshot_id: 'ss-3', status: 'changes_found', mismatch_percentage: 2.7 });
    expect(builds[1]).toMatchObject({ this_build: false, build_id: 'b-2' });
  });

  it('looks at three earlier builds by default and never more than five', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => [`$${i}`, 'A'] as [string, string]);
    expect(data(await setup(eight).call()).builds).toHaveLength(4);
    expect(data(await setup(eight).call({ builds: 5 })).builds).toHaveLength(6);
    expect((await setup(eight).call({ builds: 6 })).isError).toBe(true);
  });

  it('asks each earlier build only for this screenshot name, one build at a time', async () => {
    const { ctx, call } = setup([['$1', 'A'], ['$2', 'A'], ['$3', 'A']]);
    await call();
    const earlier = ctx.api.screenshotListRequests.filter((r) => r.buildId !== 'b-3');
    expect(earlier).toEqual([
      { buildId: 'b-2', screenshotName: 'Account' },
      { buildId: 'b-1', screenshotName: 'Account' },
    ]);
  });

  it('stays on the branch of the build asked about', async () => {
    const { call } = setup([['$1', 'A'], ['$2', 'A'], ['$3', 'A'], ['$4', 'A'], ['$5', 'A']], { branchOf: (n) => (n % 2 ? 'main' : 'feature') });
    expect(data(await call()).builds.map((b: { build_number: number }) => b.build_number)).toEqual([5, 3, 1]);
  });

  it('says when a build does not have the screenshot or its page data, and leaves those out of the count', async () => {
    const { call } = setup([['$1', 'A'], ['$2', 'A'], ['$1', 'A'], ['$1', 'A']], { skip: [3], noPageData: [2] });
    const result = await call({ element_ids: [BALANCE] });
    expect(data(result).builds[1]).toMatchObject({ build_number: 3, in_build: false });
    expect(element(result, BALANCE)).toMatchObject({
      pattern: 'not_enough_history',
      values: [
        { build_number: 4, state: 'present', text: '$1' },
        { build_number: 3, state: 'not_in_build' },
        { build_number: 2, state: 'no_page_data' },
        { build_number: 1, state: 'present', text: '$1' },
      ],
    });
  });

  it('follows the elements it is given, and names ids that are not on the screenshot', async () => {
    const { call } = setup([['$1', 'A'], ['$1', 'A'], ['$1', 'A']]);
    const result = await call({ element_ids: [BALANCE, '/html/body/nope'] });
    expect(data(result).elements_from).toBe('given');
    expect(data(result).elements).toHaveLength(1);
    expect(element(result, BALANCE).pattern).toBe('stable');
    expect(data(result).element_ids_not_found).toEqual(['/html/body/nope']);
    expect(text(result)).toContain('1 element id(s) are not on this screenshot; smartui_get_dom lists its elements with their ids.');
  });

  it('follows an element removed in this build back through the builds that had it', async () => {
    const { call } = setup([['$1', null], ['$1', 'Profile'], ['$1', 'Profile']]);
    expect(element(await call(), TITLE)).toMatchObject({
      pattern: 'new_in_this_build',
      values: [{ build_number: 3, state: 'absent' }, { build_number: 2, state: 'present', text: 'Profile' }, { build_number: 1, state: 'present', text: 'Profile' }],
    });
  });

  it('still gives the builds when no page data was captured', async () => {
    const { call } = setup([['$1', 'A'], ['$2', 'A']], { noPageData: [2, 1] });
    const result = await call();
    expect(data(result).builds).toHaveLength(2);
    expect(data(result).elements).toEqual([]);
    expect(text(result)).toContain('No page data was captured');
  });

  it('says so when the build is the oldest one', async () => {
    expect(text(await setup([['$1', 'A']]).call())).toContain('nothing to compare with');
  });

});

describe('reading a run of values', () => {
  const b = (n: number) => build({ id: `b-${n}`, number: n });
  const values = (...texts: (string | null)[]): ElementValue[] => texts.map((t, i) => ({ build: b(texts.length - i), state: t === null ? 'absent' : 'present', text: t }));
  const pattern = (...texts: (string | null)[]) => summarise({ elementId: 'e', tag: 'div', box: { x: 0, y: 0, width: 10, height: 10 } }, values(...texts)).pattern;

  it('names each pattern', () => {
    expect(pattern('a', 'a', 'a')).toBe('stable');
    expect(pattern('a', 'b', 'c')).toBe('changes_every_build');
    expect(pattern('b', 'a', 'a')).toBe('new_in_this_build');
    expect(pattern('a', 'a', 'b')).toBe('changes_sometimes');
    expect(pattern('a', 'b', 'a', 'a')).toBe('changes_sometimes');
    expect(pattern('a', 'b')).toBe('not_enough_history');
    expect(pattern(null, 'a', 'a')).toBe('new_in_this_build');
  });
});
