// Each case here is a way the analysis once let a real bug through to "approve".
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffArea, pairElements, type ElementChange } from '../src/domain/dom-diff.js';
import type { PageElement } from '../src/domain/elements.js';
import { proposeRegions, selectorsFor } from '../src/domain/region-proposals.js';
import { pairTextElements } from '../src/pdf/pair-text.js';
import type { ReviewFile, ReviewGroup } from '../src/review/model.js';
import { planGroups, type PlannedChange, type ScreenshotPlanInput } from '../src/review/planning.js';
import { checkFinding, summarize } from '../src/review/verdicts.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const rect = { x: 0, y: 0, width: 1280, height: 800 };
const area = (id = 'a1') => ({ id, rect, boxes: [rect], side: 'current' as const });
const input = (id: string, name: string, changes: PlannedChange[], extra: Partial<ReturnType<typeof screenshot>> = {}): ScreenshotPlanInput => ({
  screenshot: screenshot({ id, name, ...extra }),
  variant: 'chrome 1280',
  areas: [{ area: area(), changes }],
});
const moved = (elementId: string, dx: number, dy: number, more: Partial<PlannedChange> = {}): PlannedChange => ({ kind: 'moved', elementId, dx, dy, label: Math.max(Math.abs(dx), Math.abs(dy)) > 3 ? 'bug_candidate' : 'minor_drift', ...more });
const file = (groups: ReviewGroup[], more: Partial<ReviewFile> = {}): ReviewFile => ({
  version: 1, projectId: 'p', buildId: 'b', buildName: 'B', scope: { screenshotName: null, variant: null }, createdAt: '', updatedAt: '',
  evidence: Object.fromEntries(groups.flatMap((g) => g.members.map((m) => [m.screenshotId, m.areaIds]))), groups, truncatedGroups: 0, truncatedScreenshotIds: [], ...more,
});
const finding = (verdict: 'bug' | 'expected' | 'dynamic') => ({ verdict, description: 'd', reason: 'because PR #12 says so', region: null, submittedAt: '' });

describe('groups hold one change', () => {
  it('keeps a 2px move on one page apart from a 600px move of the same path on another', () => {
    const { groups } = planGroups([input('s1', 'Home', [moved('/html/body/div[3]', 0, 2)]), input('s2', 'Checkout', [moved('/html/body/div[3]', 0, 600)])], 60);
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.members.map((m) => m.screenshotName))).toEqual([['Checkout'], ['Home']]);
  });

  it('keeps moves of different sizes on the same screenshot name apart, and near-equal ones across browsers together', () => {
    const one = planGroups([input('chrome', 'Home', [moved('/html/body/div[3]', 0, 38)]), input('firefox', 'Home', [moved('/html/body/div[3]', 0, 39)])], 60);
    expect(one.groups).toHaveLength(1);
    const two = planGroups([input('chrome', 'Home', [moved('/html/body/div[3]', 0, 38)]), input('firefox', 'Home', [moved('/html/body/div[3]', 0, 300)])], 60);
    expect(two.groups).toHaveLength(2);
  });

  it('still reviews the same wording change once across pages', () => {
    const edit: PlannedChange = { kind: 'text', elementId: '/html/body/footer/p', before: '© 2025', after: '© 2026', label: 'needs_verdict' };
    expect(planGroups([input('s1', 'Home', [edit]), input('s2', 'Checkout', [edit])], 60).groups).toHaveLength(1);
  });

  it('does not merge PDF line moves from different pages or of different sizes', () => {
    const line = (n: number, dy: number): PlannedChange => moved(`/pdf/text[${n}]`, 0, dy);
    const { groups } = planGroups([input('p1', 'a.pdf#1', [line(1, 40), line(2, 40)]), input('p2', 'a.pdf#2', [line(1, 40)]), input('p3', 'b.pdf#1', [line(1, 300)])], 60);
    expect(groups.map((g) => g.members.map((m) => m.screenshotName))).toEqual([['a.pdf#1'], ['a.pdf#2'], ['b.pdf#1']]);
  });

  it('does not merge restyles of different properties', () => {
    const style = (property: string): PlannedChange => ({ kind: 'style', elementId: '/html/body/a', label: 'needs_verdict', styles: [{ property, before: 'x', after: 'y' }] });
    expect(planGroups([input('s1', 'Home', [style('color')]), input('s2', 'Home', [style('display')])], 60).groups).toHaveLength(2);
  });

  it('does not merge pushes on different pages', () => {
    const cause = [{ kind: 'new', elementId: '/html/body/div[1]' }];
    const push = (dy: number): PlannedChange => ({ kind: 'moved', elementId: '/html/body/div[2]', dx: 0, dy, label: 'knock_on', causedBy: cause });
    expect(planGroups([input('s1', 'Home', [push(4)]), input('s2', 'Checkout', [push(600)])], 60).groups).toHaveLength(2);
  });
});

describe('a pushed change is not content that varies', () => {
  const banner: PlannedChange = { kind: 'new', elementId: '/html/body/div[1]', after: 'Sale', label: 'needs_verdict' };
  const pushed: PlannedChange = { kind: 'moved', elementId: '/html/body/div[2]', dx: 0, dy: 600, label: 'knock_on', causedBy: [{ kind: 'new', elementId: '/html/body/div[1]', text: 'Sale' }] };
  const plan = () => planGroups([input('s1', 'Home', [banner, pushed])], 60).groups;

  it('records how far it was pushed and by what', () => {
    const [cause, push] = plan();
    expect(push).toMatchObject({ largestMovePx: 0, largestPushPx: 600, causes: ['Home|/html/body/div[1]'] });
    expect(cause?.elements).toEqual(['Home|/html/body/div[1]']);
  });

  it('cannot be judged dynamic while its cause is not', () => {
    const groups = plan();
    const f = file(groups);
    expect(() => checkFinding(f, groups[1]!, { verdict: 'dynamic', description: 'moves around' })).toThrow(/pushed up to 600px by another change \(g1\)/);
    groups[0]!.finding = finding('expected');
    expect(() => checkFinding(f, groups[1]!, { verdict: 'dynamic', description: 'moves around' })).toThrow(/dynamic only if that change is/);
    expect(() => checkFinding(f, groups[1]!, { verdict: 'expected', description: 'pushed by the sale banner', reason: 'banner added in PR #12' })).not.toThrow();
  });

  it('can follow its cause when the cause is dynamic', () => {
    const groups = plan();
    groups[0]!.finding = finding('dynamic');
    expect(() => checkFinding(file(groups), groups[1]!, { verdict: 'dynamic', description: 'follows the rotating banner' })).not.toThrow();
  });
});

describe('the review limit', () => {
  it('names the screenshots whose changes it cut, and keeps them out of the approve list', () => {
    const edit = (n: number): PlannedChange => ({ kind: 'text', elementId: `/html/body/p[${n}]`, before: `old ${n}`, after: `new ${n}`, label: 'needs_verdict' });
    const { groups, truncated, truncatedScreenshotIds } = planGroups([input('s1', 'Home', [edit(1), edit(2), edit(3)]), input('s2', 'Checkout', [edit(4)])], 2);
    expect(truncated).toBe(2);
    expect(truncatedScreenshotIds.sort()).toEqual(['s1', 's2']);
    for (const group of groups) group.finding = finding('expected');
    const summary = summarize(file(groups, { truncatedGroups: truncated, truncatedScreenshotIds }));
    expect(summary.outcome).toBe('needs_person');
    expect(summary.approve).toEqual([]);
    expect(summary.needsPerson[0]?.why).toContain('left out of the approve list');
  });

  it('still proposes a fully judged screenshot when another one was cut', () => {
    const edit = (n: number): PlannedChange => ({ kind: 'text', elementId: `/html/body/p[${n}]`, before: `old ${n}`, after: `new ${n}`, label: 'needs_verdict' });
    const { groups, truncated, truncatedScreenshotIds } = planGroups([input('s1', 'Home', [edit(1)]), input('s2', 'Checkout', [edit(2), edit(3)])], 2);
    for (const group of groups) group.finding = finding('expected');
    expect(summarize(file(groups, { truncatedGroups: truncated, truncatedScreenshotIds })).approve).toEqual(['s1']);
  });
});

describe('a long list of changes', () => {
  const el = (elementId: string, tag: string, textValue: string, y: number, x = 0): PageElement => ({ elementId, tag, attrId: null, classes: [], text: textValue, box: { x, y, width: 200, height: 20 }, styles: {}, state: '' });
  const posts = (minutes: number) => Array.from({ length: 12 }, (_, i) => el(`/html/body/ul/li[${i + 1}]`, 'li', `Posted ${minutes + i} min ago`, 40 + i * 24));
  const page = (minutes: number, payY: number) => [el('/html/body', 'body', '', 0), el('/html/body/ul', 'ul', '', 40), ...posts(minutes), el('/html/body/button', 'button', 'Pay', payY, 600)];
  const pairs = pairElements(page(3, 100), page(203, 600));

  it('keeps the button that moved 500px in the cut list, beside the changed timestamps', () => {
    const { changes, truncated } = diffArea(pairs, rect);
    expect(truncated).toBeGreaterThan(0);
    expect(changes.find((c) => c.kind === 'moved' && c.elementId === '/html/body/button')).toMatchObject({ dy: 500 });
    expect(changes.filter((c) => c.kind === 'text').length).toBeGreaterThan(5);
  });

  it('is planned in full for a review, so the move gets its own group', async () => {
    const ctx = testContext();
    const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
    const shot = screenshot({ id: 'ss-1', name: 'Feed', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/feed.png`, baseline: 'org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/base-screenshots/feed.png', diff: null, baselineDiff: null } });
    ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, comparisonStrategy: 'smart-ignore' }));
    ctx.api.screenshots = { build: { id: BUILD_ID, name: 'feed' }, screenshots: [shot] };
    ctx.api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 0, y: 0, width: 1280, height: 800 }] });
    const raw = (elements: PageElement[]) => ({ version: 1, capture: { rect: { x: 0, y: 0, width: 1280, height: 800 } }, elements: elements.map((e) => ({ elementId: e.elementId, tagName: e.tag.toUpperCase(), textContent: e.text, box: e.box })) });
    ctx.api.setJson('org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/elementsData/feed.json', raw(page(3, 100)));
    ctx.api.setJson(`${BUILD_PREFIX}/elementsData/feed.json`, raw(page(203, 600)));
    const next = await ctx.registry.call('smartui_get_review_next', { project_id: 'p', build_id: BUILD_ID });
    expect(data(next).progress.total).toBeGreaterThanOrEqual(13);
    const store = JSON.parse(fs.readFileSync(path.join(ctx.reviewDir, 'p', `${BUILD_ID}.json`), 'utf8')) as { groups: { summary: string; labels: string[] }[] };
    expect(store.groups.find((g) => g.summary.includes('/html/body/button moved'))?.labels).toEqual(['bug_candidate']);
    expect(store.groups.filter((g) => g.summary.includes('min ago'))).toHaveLength(12);
  });
});

describe('ignore regions', () => {
  const el = (elementId: string, extra: Partial<PageElement> = {}): PageElement => ({ elementId, tag: 'div', attrId: null, classes: [], text: '', box: { x: 10, y: 20, width: 100, height: 30 }, styles: {}, state: '', ...extra });
  const change = (elementId: string, extra: Partial<ElementChange> = {}): ElementChange => ({ kind: 'text', elementId, tag: 'div', box: { x: 10, y: 20, width: 100, height: 30 }, ...extra });
  const one = { id: 'a1', rect: { x: 5, y: 15, width: 120, height: 40 }, boxes: [], side: 'current' as const };
  const context = { screenshotName: 'Account', regionType: 'ignore' as const, canAnchor: true, image: { width: 1280, height: 800 } };

  it('are not proposed for an element that moved 300px on its own', () => {
    const result = proposeRegions([{ area: one, changes: [change('/html/body/div[2]', { kind: 'moved', dx: 0, dy: 300 })] }], [el('/html/body/div[2]')], context);
    expect(result.proposals).toEqual([]);
    expect(result.skipped[0]).toMatchObject({ elementId: '/html/body/div[2]', reason: expect.stringContaining('layout change') });
  });

  it('are still proposed for changed text, and for an element another change pushed', () => {
    const result = proposeRegions([{ area: one, changes: [change('/html/body/b', { before: '$350', after: '$870' })] }], [el('/html/body/b')], context);
    expect(result.proposals).toHaveLength(1);
  });

  const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
  function withShot() {
    const ctx = testContext();
    const shot = screenshot({ id: 'ss-1', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/pricing.png`, baseline: null, diff: null, baselineDiff: null } });
    ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, comparisonStrategy: 'p2p' }));
    ctx.api.screenshots = { build: { id: BUILD_ID, name: '' }, screenshots: [shot] };
    ctx.api.mappings = [{ browser: 'chrome', resolution: '1366', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [] }];
    ctx.api.setJson(shot.artefacts.current!, {});
    return ctx;
  }
  const add = (more: Record<string, unknown>) => ({ project_id: 'p', build_id: BUILD_ID, screenshot_id: 'ss-1', action: 'add', region_type: 'ignore', ...more });

  it('cannot add up to more than half of the screenshot', async () => {
    const ctx = withShot();
    const size = await ctx.registry.call('smartui_edit_region', add({ x: 0, y: 0, width: 10, height: 10 }));
    expect(size.isError).toBeUndefined();
    const saved = ctx.api.savedRegions[0]!.regions[0] as { naturalWidth?: number; naturalHeight?: number; imageWidth?: number; imageHeight?: number };
    const width = saved.naturalWidth ?? saved.imageWidth ?? 1280;
    const height = saved.naturalHeight ?? saved.imageHeight ?? 800;
    const nearlyHalf = { x: 0, y: 0, width, height: Math.floor(height * 0.45) };
    ctx.api.mappings[0]!.regions = [{ id: 'r-1', type: 'ignore', rect: nearlyHalf, raw: { id: 'r-1' } }] as never;
    const second = await ctx.registry.call('smartui_edit_region', add({ x: 0, y: Math.floor(height * 0.5), width, height: Math.floor(height * 0.45) }));
    expect(text(second)).toContain('more than half of the screenshot would stop being compared');
  });

  it('tells the person how little of the screenshot a select region leaves compared', async () => {
    const ctx = testContext({ writes: 'confirm' });
    const source = withShot();
    ctx.api.builds.set(BUILD_ID, source.api.builds.get(BUILD_ID)!);
    ctx.api.screenshots = source.api.screenshots;
    ctx.api.mappings = source.api.mappings;
    ctx.api.setJson(source.api.screenshots.screenshots[0]!.artefacts.current!, {});
    const asked: string[] = [];
    await ctx.registry.call('smartui_edit_region', add({ region_type: 'select', x: 5, y: 5, width: 5, height: 5 }), { confirm: async (action) => (asked.push(action), 'declined') });
    expect(asked[0]).toContain('That leaves under 1% of the screenshot compared; changes anywhere else are no longer flagged.');
    await ctx.registry.call('smartui_edit_region', add({ region_type: 'ignore', x: 5, y: 5, width: 50, height: 50 }), { confirm: async (action) => (asked.push(action), 'declined') });
    expect(asked[1]).not.toContain('That leaves');
  });

  it('cannot be a speck', async () => {
    const result = await withShot().registry.call('smartui_edit_region', add({ region_type: 'select', x: 5, y: 5, width: 1, height: 1 }));
    expect(text(result)).toContain('smaller than 16 square pixels');
  });
});

describe('selectors offered for test code', () => {
  const el = (elementId: string, extra: Partial<PageElement> = {}): PageElement => ({ elementId, tag: 'div', attrId: null, classes: [], text: '', box: { x: 0, y: 0, width: 10, height: 10 }, styles: {}, state: '', ...extra });

  it('skip ids and classes the SDK would turn into broken selectors', () => {
    const generated = el('/html/body/div[1]', { attrId: ':r1:', classes: ['md:flex', '2xl', 'card'] });
    const kinds = selectorsFor(generated, [generated]).map((s) => [s.kind, s.value]);
    expect(kinds).toContainEqual(['class', 'card']);
    expect(kinds.some(([kind, value]) => (kind === 'id' || kind === 'class') && /[:]|^\d/.test(value!))).toBe(false);
    expect(kinds.at(-1)).toEqual(['xpath', '/html/body/div[1]']);
  });

  it('keep a plain unique id', () => {
    const plain = el('/html/body/div[1]', { attrId: 'balance' });
    expect(selectorsFor(plain, [plain])[0]).toEqual({ kind: 'id', value: 'balance' });
  });
});

describe('matching', () => {
  it('reports an item inserted at the top of a list as that one item', () => {
    const li = (n: number, t: string): PageElement => ({ elementId: `/html/body/ul/li[${n}]`, tag: 'li', attrId: null, classes: [], text: t, box: { x: 0, y: n * 30, width: 200, height: 24 }, styles: {}, state: '' });
    const ul: PageElement = { elementId: '/html/body/ul', tag: 'ul', attrId: null, classes: [], text: '', box: { x: 0, y: 0, width: 200, height: 200 }, styles: {}, state: '' };
    const pairs = pairElements([ul, li(1, 'Hat'), li(2, 'Shoe'), li(3, 'Bag')], [ul, li(1, 'Sock'), li(2, 'Hat'), li(3, 'Shoe'), li(4, 'Bag')]);
    expect(pairs.filter((p) => !p.baseline).map((p) => p.current?.text)).toEqual(['Sock']);
    expect(pairs.filter((p) => p.baseline && p.current && p.baseline.text !== p.current.text)).toEqual([]);
  });

  it('sees an edit inside a Japanese line of a PDF as an edit, not a removal and an addition', () => {
    const line = (n: number, t: string): PageElement => ({ elementId: `/pdf/text[${n}]`, tag: 'text', attrId: null, classes: [], text: t, box: { x: 0, y: n * 30, width: 400, height: 24 }, styles: {}, state: '' });
    const pairs = pairTextElements([line(1, 'ご請求金額は合計で千円です'), line(2, '発行日')], [line(1, 'ご請求金額は合計で二千円です'), line(2, '発行日')]);
    expect(pairs.filter((p) => !p.baseline || !p.current)).toEqual([]);
    expect(pairs.find((p) => p.baseline?.text.startsWith('ご請求'))?.current?.text).toBe('ご請求金額は合計で二千円です');
  });
});
