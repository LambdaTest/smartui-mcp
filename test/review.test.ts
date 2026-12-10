import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ReviewFile, ReviewGroup } from '../src/review/model.js';
import { planGroups, type ScreenshotPlanInput } from '../src/review/planning.js';
import { FileReviewStore } from '../src/review/review-store.js';
import { checkFinding, summarize } from '../src/review/verdicts.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const rect = { x: 10, y: 10, width: 50, height: 20 };
const area = (id: string, r = rect) => ({ id, rect: r, boxes: [r], side: 'current' as const });
const heading = { kind: 'text' as const, elementId: '/html/body/h1', before: 'Profile settings', after: 'Account settings', label: 'needs_verdict' as const };
const moved = { kind: 'moved' as const, elementId: '/html/body/main', dx: -40, dy: 44, label: 'bug_candidate' as const };
const price = { kind: 'text' as const, elementId: '/html/body/b', before: '$350', after: '$870', label: 'dynamic_candidate' as const };

function input(id: string, variant: string, areas: ScreenshotPlanInput['areas'], status: 'changes_found' | 'new' = 'changes_found'): ScreenshotPlanInput {
  return { screenshot: screenshot({ id, name: 'Account', status }), variant, areas };
}

describe('planGroups', () => {
  it('gives each change in a whole-page area its own group, and judges knock-on moves once per cause', () => {
    const banner = { kind: 'new' as const, elementId: '/html/body/main/div[1]', after: 'Cards expire soon', label: 'needs_verdict' as const };
    const cause = [{ kind: 'new', elementId: '/html/body/main/div[1]', text: 'Cards expire soon' }];
    const pushedTable = { kind: 'moved' as const, elementId: '/html/body/main/table', dx: 0, dy: 44, label: 'knock_on' as const, causedBy: cause };
    const pushedCard = { kind: 'moved' as const, elementId: '/html/body/main/div[2]', dx: 0, dy: 44, label: 'knock_on' as const, causedBy: cause };
    const page = area('a1', { x: 0, y: 0, width: 1280, height: 600 });
    const { groups } = planGroups(
      [
        input('chrome', 'chrome 1280', [{ area: page, changes: [heading, banner, pushedTable, pushedCard] }]),
        input('firefox', 'firefox 1280', [{ area: page, changes: [heading, banner, pushedTable, pushedCard] }]),
      ],
      60,
    );
    expect(groups.map((g) => [g.summary, g.members.map((m) => m.variant), g.labels, g.largestMovePx])).toEqual([
      ['"Profile settings" became "Account settings"', ['chrome 1280', 'firefox 1280'], ['needs_verdict'], 0],
      ['new "Cards expire soon"', ['chrome 1280', 'firefox 1280'], ['needs_verdict'], 0],
      ['2 element(s) moved or resized only because of the new "Cards expire soon"', ['chrome 1280', 'firefox 1280'], ['knock_on'], 0],
    ]);
  });

  it('groups the same page change across variants and keeps pixel-only changes per place', () => {
    const { groups } = planGroups(
      [
        input('chrome', 'chrome 1280', [{ area: area('a1'), changes: [heading] }, { area: area('a2', { x: 900, y: 10, width: 9, height: 9 }), changes: [] }]),
        input('firefox', 'firefox 1280', [{ area: area('a1'), changes: [heading] }]),
      ],
      60,
    );
    const page = groups.find((g) => g.kind === 'page_change')!;
    expect(page.members.map((m) => [m.screenshotId, m.areaIds])).toEqual([
      ['chrome', ['a1']],
      ['firefox', ['a1']],
    ]);
    expect(page.summary).toBe('"Profile settings" became "Account settings"');
    expect(groups.filter((g) => g.kind === 'pixel_change')).toHaveLength(1);
  });

  it('puts likely bugs first, dynamic-looking changes after, and new screenshots last', () => {
    const { groups } = planGroups(
      [
        input('s1', 'chrome', [{ area: area('a1'), changes: [price] }]),
        input('s2', 'chrome', [], 'new'),
        input('s3', 'chrome', [{ area: area('a1'), changes: [moved] }]),
        input('s4', 'chrome', [{ area: area('a1'), changes: [heading] }]),
      ],
      60,
    );
    expect(groups.map((g) => [g.id, g.kind, g.labels[0] ?? '-'])).toEqual([
      ['g1', 'page_change', 'bug_candidate'],
      ['g2', 'page_change', 'needs_verdict'],
      ['g3', 'page_change', 'dynamic_candidate'],
      ['g4', 'new_screenshot', '-'],
    ]);
    expect(groups[0]?.largestMovePx).toBe(44);
  });

});

function file(groups: ReviewGroup[], evidence: Record<string, string[]> = {}, history: ReviewFile['history'] = {}): ReviewFile {
  return {
    version: 1, projectId: 'p', buildId: 'b', buildName: 'B', buildType: null, projectCategory: null, scope: { screenshotName: null, variant: null },
    createdAt: '', updatedAt: '', evidence, history, planned: null, groups, truncatedGroups: 0, truncatedScreenshotIds: [], unplannedScreenshots: 0, groupedBy: 'page_changes' as const, aiSummary: null,
  };
}

function group(overrides: Partial<ReviewGroup> = {}): ReviewGroup {
  return {
    id: 'g1', kind: 'page_change', summary: 's', labels: [], largestMovePx: 0, largestPushPx: 0, elements: [], causes: [], finding: null, ai: null,
    members: [{ screenshotId: 'chrome', screenshotName: 'Account', variant: 'chrome', areaIds: ['a1', 'a2'], rects: [rect, rect] }],
    ...overrides,
  };
}

describe('checkFinding', () => {
  it('refuses a finding until every area of the representative screenshot has evidence', () => {
    const g = group();
    expect(() => checkFinding(file([g], { chrome: ['a1'] }), g, { verdict: 'bug', description: 'broken' })).toThrow(/a2 of screenshot chrome/);
    expect(() => checkFinding(file([g], { chrome: ['a1', 'a2'] }), g, { verdict: 'bug', description: 'broken' })).not.toThrow();
  });

  it('needs a cited reason for expected changes', () => {
    const g = group();
    const ok = file([g], { chrome: ['a1', 'a2'] });
    expect(() => checkFinding(ok, g, { verdict: 'expected', description: 'renamed' })).toThrow(/reason/);
    expect(() => checkFinding(ok, g, { verdict: 'expected', description: 'renamed', reason: 'PR #4012 renames the heading' })).not.toThrow();
  });

  it('does not let a move over 3px be called dynamic', () => {
    const g = group({ largestMovePx: 44 });
    expect(() => checkFinding(file([g], { chrome: ['a1', 'a2'] }), g, { verdict: 'dynamic', description: 'moves' })).toThrow(/44px/);
  });

  describe('a dynamic verdict', () => {
    const seen = { chrome: ['a1', 'a2'] };
    const dynamic = { verdict: 'dynamic' as const, description: 'clock in the header', reason: 'a clock that shows the time of the run' };
    const text = '/html/body/p';
    const at = (x: number, y: number) => ({ x, y, width: 50, height: 10 });
    // One element as a history read records it: the kind of its change, and in how many comparisons it differed.
    const followed = (differentIn: number, compared: number, more: { kind?: string; box?: ReturnType<typeof at> } = {}) => ({ kind: 'text', differentIn, compared, box: at(0, 0), ...more });
    const read = (elements: Record<string, ReturnType<typeof followed>>, complete = true, pageData = true) => ({ complete, pageData, elements });
    const edit = (more: Partial<ReviewGroup> = {}) => group({ elements: [`Account|${text}`], ...more });

    it('needs a reason', () => {
      const g = edit();
      expect(() => checkFinding(file([g], seen, { chrome: read({ [text]: followed(3, 3) }) }), g, { verdict: 'dynamic', description: 'clock in the header' })).toThrow(/needs a reason/);
    });

    it('is refused until the history of the screenshot was read in this review', () => {
      const g = edit();
      expect(() => checkFinding(file([g], seen), g, dynamic)).toThrow(expect.objectContaining({ message: expect.stringContaining('has not been read'), hint: expect.stringContaining('no element_ids') }));
      expect(() => checkFinding(file([g], seen, { chrome: read({ [text]: followed(3, 3) }) }), g, dynamic)).not.toThrow();
    });

    it('is refused unless history shows the text differed between most builds, and at least twice', () => {
      const g = edit();
      const withHistory = (differentIn: number, compared: number) => file([g], seen, { chrome: read({ [text]: followed(differentIn, compared) }) });
      expect(() => checkFinding(withHistory(1, 3), g, dynamic)).toThrow(/differed in 1 of 3 build-to-build comparisons.*an edit, not content that varies on every run/);
      expect(() => checkFinding(withHistory(0, 3), g, dynamic)).toThrow(/has not varied between builds/);
      // Renamed twice in five builds: two edits, not a value that changes on every run.
      expect(() => checkFinding(withHistory(2, 5), g, dynamic)).toThrow(/differed in 2 of 5/);
      expect(() => checkFinding(withHistory(2, 3), g, dynamic)).not.toThrow();
      expect(() => checkFinding(withHistory(5, 5), g, dynamic)).not.toThrow();
      // One earlier build cannot show variation, so a one-off edit there is not let through on the reason alone.
      expect(() => checkFinding(withHistory(1, 1), g, dynamic)).toThrow(/too few earlier builds/);
      expect(() => checkFinding(withHistory(0, 0), g, dynamic)).toThrow(/too few earlier builds/);
    });

    it('is not held to a text history for a change the history cannot follow, such as an image', () => {
      const image = group({ elements: ['Account|/html/body/img'] });
      expect(() => checkFinding(file([image], seen), image, dynamic)).toThrow(/has not been read/);
      // An image that differs on every run shows the same (empty) text in every build.
      expect(() => checkFinding(file([image], seen, { chrome: read({ '/html/body/img': followed(0, 3, { kind: 'state' }) }) }), image, dynamic)).not.toThrow();
      // A restyle is not followed at all.
      expect(() => checkFinding(file([image], seen, { chrome: read({}) }), image, dynamic)).not.toThrow();
    });

    it('is refused when more elements changed than the read followed and its own element is among those left out', () => {
      const g = edit();
      expect(() => checkFinding(file([g], seen, { chrome: read({}, false) }), g, dynamic)).toThrow(/More elements changed/);
      expect(() => checkFinding(file([g], seen, { chrome: read({ [text]: followed(3, 3) }, false) }), g, dynamic)).not.toThrow();
    });

    describe('for a group of the AI summary', () => {
      const on = (id: string, name: string, rects = [at(0, 0)]) => ({ screenshotId: id, screenshotName: name, variant: 'chrome', areaIds: ['a1'], rects });
      const g = group({ kind: 'ai_change', members: [on('assets-chrome', 'Broken assets'), on('assets-firefox', 'Broken assets'), on('notes-chrome', 'Notes')] });
      const both = { 'assets-chrome': ['a1'], 'notes-chrome': ['a1'] };
      const varies = read({ '/p': followed(3, 3) });

      it('needs evidence for one screenshot of every page in it', () => {
        const bug = { verdict: 'bug' as const, description: 'wrong text' };
        expect(() => checkFinding(file([g], { 'assets-chrome': ['a1'] }), g, bug)).toThrow(/a1 of screenshot notes-chrome/);
        expect(() => checkFinding(file([g], both), g, bug)).not.toThrow();
      });

      it('needs the history of every such screenshot, complete', () => {
        expect(() => checkFinding(file([g], both, { 'assets-chrome': varies }), g, dynamic)).toThrow(/history of screenshot notes-chrome/);
        expect(() => checkFinding(file([g], both, { 'assets-chrome': varies, 'notes-chrome': read({ '/p': followed(3, 3) }, false) }), g, dynamic)).toThrow(/More elements changed/);
      });

      it('answers for the changed text that lies mostly inside its rectangles, and for no other', () => {
        const history = (elements: Record<string, ReturnType<typeof followed>>) => file([g], both, { 'assets-chrome': varies, 'notes-chrome': read(elements) });
        // An edited line inside the group's rectangle is refused, whatever else on the page varies.
        expect(() => checkFinding(history({ '/p[1]': followed(1, 3), '/clock': followed(3, 3, { box: at(500, 500) }) }), g, dynamic)).toThrow(/"Notes"\) differed in 1 of 3/);
        // The edited line is elsewhere on the page.
        expect(() => checkFinding(history({ '/p[1]': followed(1, 3, { box: at(500, 500) }), '/clock': followed(3, 3) }), g, dynamic)).not.toThrow();
        // A rectangle drawn a little too generously touches the heading above the clock; the heading is not the group's.
        expect(() => checkFinding(history({ '/h1': followed(1, 3, { box: { x: 0, y: -26, width: 300, height: 30 } }), '/clock': followed(3, 3) }), g, dynamic)).not.toThrow();
        // A rectangle drawn round the few changed words of a full-width line stands for that line.
        expect(() => checkFinding(history({ '/h1': followed(1, 3, { box: { x: -5, y: -6, width: 1216, height: 28 } }) }), g, dynamic)).toThrow(/differed in 1 of 3/);
        // An image in the rectangle that differs on every run does not count against it.
        expect(() => checkFinding(history({ '/img': followed(0, 3, { kind: 'state' }), '/clock': followed(3, 3) }), g, dynamic)).not.toThrow();
      });

      it('is refused when the AI says it is a text change and no changed text the history followed is inside it', () => {
        const ai = (changeType: string, category: string, elementType: string) => ({ groupId: 'ai-1', category, changeType, elementType, likelyBug: false, bugSignals: [], action: '', actionId: '' });
        const nothingInside = { 'assets-chrome': varies, 'notes-chrome': read({ '/elsewhere': followed(1, 3, { box: at(500, 500) }) }) };
        const text = group({ ...g, ai: ai('TEXT_CHANGED', 'content', 'text') });
        expect(() => checkFinding(file([text], both, nothingInside), text, dynamic)).toThrow(expect.objectContaining({ message: expect.stringContaining('describes this group as a change of text'), hint: expect.stringContaining('smartui_get_dom_changes with screenshot_id notes-chrome') }));
        // A history read that found no changed text at all on the page is no better.
        expect(() => checkFinding(file([text], both, { 'assets-chrome': varies, 'notes-chrome': read({}) }), text, dynamic)).toThrow(/change of text/);
        // A changed input or other element whose text the history does not follow is no match for a change of text.
        expect(() => checkFinding(file([text], both, { 'assets-chrome': varies, 'notes-chrome': read({ '/input': followed(0, 3, { kind: 'state' }) }) }), text, dynamic)).toThrow(/change of text/);
        // A screenshot without page structure has nothing to follow: the reason stands, as for a pixel change without an AI summary.
        expect(() => checkFinding(file([text], both, { 'assets-chrome': varies, 'notes-chrome': read({}, true, false) }), text, dynamic)).not.toThrow();
        // Not a change of wording (moved, resized or recoloured text, a button, an image): the history cannot follow it, and the reason stands.
        for (const other of [ai('FILL_RECOLOURED', 'colour', 'button'), ai('TEXT_RECOLOURED', 'colour', 'text'), ai('TEXT_MOVED', 'layout', 'text'), ai('IMAGE_CHANGED', 'content', 'image')]) {
          const groupOf = group({ ...g, ai: other });
          expect(() => checkFinding(file([groupOf], both, nothingInside), groupOf, dynamic), other.changeType).not.toThrow();
        }
        // Text the history did follow inside the rectangle is judged on what it shows, as before.
        expect(() => checkFinding(file([text], both, { 'assets-chrome': varies, 'notes-chrome': read({ '/p': followed(3, 3) }) }), text, dynamic)).not.toThrow();
      });
    });
  });

  it('needs no evidence for a new screenshot but refuses calling it dynamic', () => {
    const g = group({ kind: 'new_screenshot', members: [{ screenshotId: 's', screenshotName: 'n', variant: 'v', areaIds: [], rects: [] }] });
    expect(() => checkFinding(file([g]), g, { verdict: 'expected', description: 'added', reason: 'user added the page today' })).not.toThrow();
    expect(() => checkFinding(file([g]), g, { verdict: 'dynamic', description: 'x' })).toThrow();
  });
});

describe('summarize', () => {
  const finding = (verdict: 'bug' | 'expected' | 'dynamic') => ({ verdict, description: 'd', reason: null, region: null, submittedAt: '' });
  const member = (id: string) => ({ screenshotId: id, screenshotName: 'n', variant: 'v', areaIds: ['a1'], rects: [rect] });

  it('fails on any bug and rejects only the screenshots it touches', () => {
    const s = summarize(file([group({ id: 'g1', finding: finding('bug'), members: [member('x')] }), group({ id: 'g2', finding: finding('expected'), members: [member('y')] })]));
    expect(s).toMatchObject({ outcome: 'fail', reject: ['x'], approve: ['y'] });
  });

  it('passes when every group is expected or dynamic, and names the areas of dynamic ones for region proposals', () => {
    const s = summarize(file([group({ id: 'g1', finding: finding('dynamic'), members: [member('x')] }), group({ id: 'g2', finding: finding('expected'), members: [member('x')] })]));
    expect(s).toMatchObject({ outcome: 'pass', approve: ['x'], regions: [], regionAreas: [{ screenshotId: 'x', areaIds: ['a1'], elementIds: [], groupId: 'g1' }], withheld: null });
  });

  it('proposes no approval and no region while a group is unjudged, but still proposes rejections', () => {
    const dynamic = group({ id: 'g1', finding: finding('dynamic'), members: [member('x')] });
    const open = group({ id: 'g2', members: [member('y')] });
    const waiting = summarize(file([dynamic, open]));
    expect(waiting).toMatchObject({ outcome: 'needs_person', approve: [], regions: [], regionAreas: [], reject: [] });
    expect(waiting.withheld).toContain('1 of 2 change group(s) are not judged yet');
    const failing = summarize(file([dynamic, open, group({ id: 'g3', finding: finding('bug'), members: [member('z')] })]));
    expect(failing).toMatchObject({ outcome: 'fail', approve: [], regionAreas: [], reject: ['z'] });
  });

  it('proposes nothing, and fails nothing, from a review whose build changed after it was planned', () => {
    const changed = { changedScreenshotIds: ['y'], newOpenScreenshotIds: ['login'] };
    const s = summarize(file([group({ id: 'g1', finding: finding('expected'), members: [member('x')] }), group({ id: 'g2', finding: finding('bug'), members: [member('y')] })]), changed);
    // The bug was found on an image that has since been replaced, perhaps by its fix.
    expect(s).toMatchObject({ outcome: 'needs_person', approve: [], reject: [] });
    expect(s.withheld).toContain('restart: true');
    expect(s.needsPerson).toEqual([{ groupId: '-', why: expect.stringContaining('1 screenshot(s) now need review and are in no group') }]);
  });

  it('needs a person while anything is unjudged', () => {
    const s = summarize(file([group({ id: 'g1', finding: finding('expected'), members: [member('x')] }), group({ id: 'g2', members: [member('x')] })]));
    expect(s).toMatchObject({ outcome: 'needs_person', approve: [], needsPerson: [{ groupId: 'g2', why: 'not reviewed' }] });
  });

  it('emits an explicit dynamic region once, for the representative screenshot only', () => {
    const regionBox = { x: 1400, y: 20, width: 80, height: 20 };
    const big = { screenshotId: 'desktop', screenshotName: 'n', variant: 'chrome 1440', areaIds: ['a1'], rects: [rect, { x: 5, y: 5, width: 9, height: 9 }] };
    const small = { screenshotId: 'phone', screenshotName: 'n', variant: 'chrome 390', areaIds: ['a1'], rects: [rect] };
    const withRegion = { verdict: 'dynamic' as const, description: 'd', reason: null, region: regionBox, submittedAt: '' };
    const s = summarize(file([group({ id: 'g1', finding: withRegion, members: [big, small] })]));
    expect(s.regions).toEqual([{ screenshotId: 'desktop', rect: regionBox, groupId: 'g1' }]);
  });

  it('names each member own areas, not raw pixel boxes, when a dynamic verdict has no explicit region', () => {
    const r2 = { x: 70, y: 80, width: 10, height: 10 };
    const m1 = { screenshotId: 'a', screenshotName: 'n', variant: 'v', areaIds: ['a1', 'a2'], rects: [rect, r2] };
    const m2 = { screenshotId: 'b', screenshotName: 'n', variant: 'v', areaIds: ['a1'], rects: [rect] };
    const s = summarize(file([group({ id: 'g1', finding: finding('dynamic'), members: [m1, m2] })]));
    expect(s.regions).toEqual([]);
    expect(s.regionAreas).toEqual([
      { screenshotId: 'a', areaIds: ['a1', 'a2'], elementIds: [], groupId: 'g1' },
      { screenshotId: 'b', areaIds: ['a1'], elementIds: [], groupId: 'g1' },
    ]);
  });

  it('names the dynamic element with its area, since the area can hold a change judged otherwise', () => {
    const clock = group({ id: 'g1', finding: finding('dynamic'), elements: ['n|/html/body/span'], members: [member('x')] });
    const heading = group({ id: 'g2', finding: finding('expected'), elements: ['n|/html/body/h1'], members: [member('x')] });
    expect(summarize(file([clock, heading])).regionAreas).toEqual([{ screenshotId: 'x', areaIds: ['a1'], elementIds: ['/html/body/span'], groupId: 'g1' }]);
    // A group from the AI summary names no elements; the ones the history followed inside its rectangles are named.
    const inside = { kind: 'text', differentIn: 3, compared: 3, box: rect };
    const outside = { kind: 'text', differentIn: 1, compared: 3, box: { x: rect.x + 900, y: rect.y + 900, width: 10, height: 10 } };
    const ai = group({ id: 'g1', kind: 'ai_change', finding: finding('dynamic'), members: [member('x')] });
    const withHistory = file([ai], {}, { x: { complete: true, pageData: true, elements: { '/html/body/span': inside, '/html/body/h1': outside } } });
    expect(summarize(withHistory).regionAreas).toEqual([{ screenshotId: 'x', areaIds: ['a1'], elementIds: ['/html/body/span'], groupId: 'g1' }]);
  });
});

describe('FileReviewStore', () => {
  it('saves and loads a review, and serialises concurrent updates', async () => {
    const store = new FileReviewStore(fs.mkdtempSync(path.join(os.tmpdir(), 'review-store-')));
    await store.save(file([group()]));
    const order: string[] = [];
    await Promise.all(
      ['first', 'second'].map((name) =>
        store.withLock('p', 'b', async () => {
          order.push(`${name}-in`);
          await new Promise((r) => setTimeout(r, 20));
          order.push(`${name}-out`);
        }),
      ),
    );
    // Either may win the lock; what matters is that one finishes before the other starts.
    expect([order[0]?.split('-')[0], order[1]?.split('-')[0]]).toEqual([order[0]?.split('-')[0], order[0]?.split('-')[0]]);
    expect(order.map((step) => step.split('-')[1])).toEqual(['in', 'out', 'in', 'out']);
    expect((await store.load('p', 'b'))?.groups[0]?.id).toBe('g1');
    expect(await store.remove('p', 'b')).toBe(true);
    expect(await store.load('p', 'b')).toBeNull();
  });

  it('reports a damaged file instead of trusting it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-store-'));
    fs.mkdirSync(path.join(dir, 'p'));
    fs.writeFileSync(path.join(dir, 'p', 'b.json'), '{"version":2}');
    await expect(new FileReviewStore(dir).load('p', 'b')).rejects.toThrow(/unreadable/);
  });
});

describe('review tools, end to end', () => {
  const REF = { project_id: 'p', build_id: 'b' };
  const real = (name: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));

  function setup() {
    const ctx = testContext();
    const variants = ['chrome', 'firefox'].map((browser) =>
      screenshot({
        id: `ss-${browser}`, name: 'Account', browser, viewport: '1280',
        artefacts: { current: `${BUILD_PREFIX}/base-screenshots/Account_${browser}.png`, baseline: `org-33244476/p/base/base-screenshots/Account_${browser}.png`, diff: null, baselineDiff: null },
      }),
    );
    ctx.api.screenshots = { build: { id: 'b', name: 'mcp-e2e-changes' }, screenshots: [...variants, screenshot({ id: 'ss-new', name: 'Pricing', status: 'new' })] };
    for (const browser of ['chrome', 'firefox']) {
      ctx.api.setJson(`${BUILD_PREFIX}/diffs/ss-${browser}.json`, { capturedDiffs: [{ x: 37, y: 26, width: 189, height: 21 }], baselineDiffs: [] });
      ctx.api.setJson(`${BUILD_PREFIX}/elementsData/Account_${browser}.json`, real('stage-account-chrome-current'));
      ctx.api.setJson(`org-33244476/p/base/elementsData/Account_${browser}.json`, real('stage-account-chrome-baseline'));
    }
    return ctx;
  }

  it('walks a build from start to a result, enforcing the evidence check', async () => {
    const { registry } = setup();
    const start = await registry.call('smartui_get_review_next', REF);
    expect(data(start).progress).toEqual({ total: 2, reviewed: 0, remaining: 2, beyond_limit: 0 });
    expect(data(start).next_group).toMatchObject({ group_id: 'g1', kind: 'page_change', screenshots: [{ screenshot_id: 'ss-chrome' }, { screenshot_id: 'ss-firefox' }] });
    expect(data(start).evidence_needed).toEqual({ screenshot_id: 'ss-chrome', area_ids: ['a1'] });
    expect(text(start)).toContain('Review started');

    const tooEarly = await registry.call('smartui_submit_review_finding', { ...REF, group_id: 'g1', verdict: 'expected', description: 'Heading renamed', reason: 'PR #4012 renames it' });
    expect(data(tooEarly).error).toMatchObject({ code: 'invalid_input', hint: expect.stringContaining('smartui_get_change_evidence') });

    await registry.call('smartui_get_change_evidence', { ...REF, screenshot_id: 'ss-chrome', area_ids: ['a1'] });
    const recorded = await registry.call('smartui_submit_review_finding', { ...REF, group_id: 'g1', verdict: 'expected', description: 'Heading renamed', reason: 'PR #4012 renames it' });
    expect(data(recorded).next_group).toMatchObject({ group_id: 'g2', kind: 'new_screenshot' });

    const open = await registry.call('smartui_finish_review', REF);
    expect(data(open)).toMatchObject({ outcome: 'needs_person', proposed_actions: { approve_screenshot_ids: [], regions: [], propose_regions_for: [], withheld: expect.stringContaining('1 of 2') } });

    const resumed = await registry.call('smartui_get_review_next', REF);
    expect(text(resumed)).toContain('Review resumed');
    expect(data(resumed).progress.reviewed).toBe(1);
    expect(data(resumed).build_changed).toBeUndefined();

    await registry.call('smartui_submit_review_finding', { ...REF, group_id: 'g2', verdict: 'expected', description: 'New pricing page', reason: 'the user added the page in PR #4020' });
    const done = await registry.call('smartui_finish_review', REF);
    expect(data(done)).toMatchObject({ outcome: 'pass', proposed_actions: { approve_screenshot_ids: ['ss-chrome', 'ss-firefox', 'ss-new'] } });
    expect(data(done).proposed_actions.withheld).toBeUndefined();
  });

  it('takes a dynamic verdict only after the history was read, and refuses it for a change made once', async () => {
    const { api, registry } = setup();
    api.buildList = [{ id: 'b', number: 3 }, { id: 'b2', number: 2 }, { id: 'b1', number: 1 }].map((b) => ({ ...build({ id: b.id, name: `build-${b.number}` }), number: b.number }));
    // The two earlier builds showed what this build's baseline shows, so the heading changed only now.
    for (const earlier of ['b2', 'b1']) {
      const key = `org-33244476/p/${earlier}/base-screenshots/Account_chrome.png`;
      api.screenshotsByBuild.set(earlier, [screenshot({ id: `ss-${earlier}`, name: 'Account', browser: 'chrome', viewport: '1280', artefacts: { current: key, baseline: null, diff: null, baselineDiff: null } })]);
      api.setJson(`org-33244476/p/${earlier}/elementsData/Account_chrome.json`, real('stage-account-chrome-baseline'));
    }
    await registry.call('smartui_get_review_next', REF);
    await registry.call('smartui_get_change_evidence', { ...REF, screenshot_id: 'ss-chrome', area_ids: ['a1'] });
    const dynamic = { ...REF, group_id: 'g1', verdict: 'dynamic', description: 'Heading text differs' };
    expect(data(await registry.call('smartui_submit_review_finding', dynamic)).error.message).toContain('needs a reason');
    const reasoned = { ...dynamic, reason: 'the heading shows a value that differs on every run' };
    expect(data(await registry.call('smartui_submit_review_finding', reasoned)).error).toMatchObject({ code: 'invalid_input', hint: expect.stringContaining('smartui_get_screenshot_history with screenshot_id ss-chrome') });
    const history = await registry.call('smartui_get_screenshot_history', { ...REF, screenshot_id: 'ss-chrome' });
    expect(data(history).elements.map((e: { pattern: string }) => e.pattern)).toContain('new_in_this_build');
    const refused = await registry.call('smartui_submit_review_finding', reasoned);
    expect(data(refused).error.message).toContain('differed in 1 of 2 build-to-build comparisons');
    expect(data(refused).error.message).toContain('that is an edit');
    expect(data(await registry.call('smartui_get_review_next', REF)).progress.reviewed).toBe(0);
  });

  it('still gives evidence and history when the saved review cannot be read, and says so only where the review is asked for', async () => {
    const { api, registry, reviewDir } = setup();
    api.buildList = [build({ id: 'b', name: 'mcp-e2e-changes' })];
    await registry.call('smartui_get_review_next', REF);
    fs.writeFileSync(path.join(reviewDir, 'p', 'b.json'), '{"version":1,"history":{"ss-chrome":"not what this release writes"}}');
    expect(data(await registry.call('smartui_get_change_evidence', { ...REF, screenshot_id: 'ss-chrome', area_ids: ['a1'] })).areas).toHaveLength(1);
    expect(data(await registry.call('smartui_get_screenshot_history', { ...REF, screenshot_id: 'ss-chrome' })).error).toBeUndefined();
    expect(data(await registry.call('smartui_get_review_next', REF)).error).toMatchObject({ hint: expect.stringContaining('restart') });
    expect(data(await registry.call('smartui_get_review_next', { ...REF, restart: true })).progress.reviewed).toBe(0);
  });

  it('does not fail a build on a bug whose screenshot was fixed and uploaded again', async () => {
    const { api, registry } = setup();
    await registry.call('smartui_get_review_next', REF);
    await registry.call('smartui_get_change_evidence', { ...REF, screenshot_id: 'ss-chrome', area_ids: ['a1'] });
    await registry.call('smartui_submit_review_finding', { ...REF, group_id: 'g1', verdict: 'bug', description: 'Heading is wrong' });
    expect(data(await registry.call('smartui_finish_review', REF))).toMatchObject({ outcome: 'fail', proposed_actions: { reject_screenshot_ids: ['ss-chrome', 'ss-firefox'] } });
    // The fix is uploaded under the same build name: the rows have a new revision and, with no difference left, are approved.
    api.screenshots = { ...api.screenshots, screenshots: api.screenshots.screenshots.map((s) => (s.name === 'Account' ? { ...s, status: 'approved' as const, revision: 'fixed' } : s)) };
    const finished = await registry.call('smartui_finish_review', REF);
    expect(data(finished)).toMatchObject({ outcome: 'needs_person', build_changed: { screenshots_changed: 2 }, proposed_actions: { reject_screenshot_ids: [], approve_screenshot_ids: [] } });
  });

  it('says on resume and on finish that the build changed after the review was planned', async () => {
    const { api, registry } = setup();
    await registry.call('smartui_get_review_next', REF);
    await registry.call('smartui_get_change_evidence', { ...REF, screenshot_id: 'ss-chrome', area_ids: ['a1'] });
    await registry.call('smartui_submit_review_finding', { ...REF, group_id: 'g1', verdict: 'expected', description: 'Heading renamed', reason: 'PR #4012 renames it' });
    // Acting on the review does not make its plan out of date: an approval leaves the revision alone, and a move to the baseline has its own status.
    const acted = api.screenshots.screenshots;
    api.screenshots = { ...api.screenshots, screenshots: acted.map((s) => (s.id === 'ss-firefox' ? { ...s, status: 'approved' as const } : s)) };
    expect(data(await registry.call('smartui_get_review_next', REF)).build_changed).toBeUndefined();
    api.screenshots = { ...api.screenshots, screenshots: acted.map((s) => (s.id === 'ss-firefox' ? { ...s, status: 'moved' as const, revision: 'after-move' } : s)) };
    expect(data(await registry.call('smartui_get_review_next', REF)).build_changed).toBeUndefined();
    // "Login" was approved when the review was planned; it is uploaded again and now differs. "Account" on chrome is compared again.
    const login = screenshot({ id: 'ss-login', name: 'Login', status: 'changes_found', revision: 'r2' });
    api.screenshots = { ...api.screenshots, screenshots: [...api.screenshots.screenshots.map((s) => (s.id === 'ss-chrome' ? { ...s, revision: 'r2' } : s)), login] };
    const resumed = await registry.call('smartui_get_review_next', REF);
    expect(text(resumed)).toContain('The build changed after this review was planned');
    expect(data(resumed).build_changed).toMatchObject({ screenshots_changed: 1, screenshots_now_open: 1, changed_screenshot_ids: ['ss-chrome'], now_open_screenshot_ids: ['ss-login'], note: expect.stringContaining('restart: true') });
    const finished = await registry.call('smartui_finish_review', REF);
    expect(data(finished)).toMatchObject({ outcome: 'needs_person', proposed_actions: { approve_screenshot_ids: [], withheld: expect.stringContaining('build changed') } });
    expect(data(finished).build_changed.now_open_screenshot_ids).toEqual(['ss-login']);
    const again = await registry.call('smartui_get_review_next', { ...REF, restart: true });
    expect(data(again).build_changed).toBeUndefined();
    expect(JSON.stringify(data(await registry.call('smartui_finish_review', REF)).changes)).toContain('ss-login');
  });

  it('reviews the latest build when build_id is left out, and resets on request', async () => {
    const { api, registry } = setup();
    api.latest = { id: 'b', number: 2, name: 'mcp-e2e-changes', status: 'completed', overallStatus: 'pending-approval', branch: null, isBaseline: false, baselineBuildId: null, partial: false, commitId: null, createdAt: null, category: 'omni', networkErrors: 0, comparisonStrategy: 'smart-ignore' };
    expect(data(await registry.call('smartui_get_review_next', { project_id: 'p' })).build_id).toBe('b');
    expect(data(await registry.call('smartui_clean_local_files', REF)).deleted).toBe(true);
    expect(data(await registry.call('smartui_finish_review', REF)).error.code).toBe('not_found');
  });
});
