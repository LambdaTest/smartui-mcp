import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ReviewFile, ReviewGroup } from '../src/review/model.js';
import { planGroups, type ScreenshotPlanInput } from '../src/review/planning.js';
import { FileReviewStore } from '../src/review/review-store.js';
import { checkFinding, summarize } from '../src/review/verdicts.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, screenshot } from './helpers/fixtures.js';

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

function file(groups: ReviewGroup[], evidence: Record<string, string[]> = {}): ReviewFile {
  return {
    version: 1, projectId: 'p', buildId: 'b', buildName: 'B', scope: { screenshotName: null, variant: null },
    createdAt: '', updatedAt: '', evidence, groups, truncatedGroups: 0, truncatedScreenshotIds: [], unplannedScreenshots: 0, groupedBy: 'page_changes' as const, aiSummary: null,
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

  it('passes when every group is expected or dynamic, and proposes regions for dynamic ones', () => {
    const s = summarize(file([group({ id: 'g1', finding: finding('dynamic'), members: [member('x')] }), group({ id: 'g2', finding: finding('expected'), members: [member('x')] })]));
    expect(s).toMatchObject({ outcome: 'pass', approve: ['x'], regions: [{ screenshotId: 'x', rect, groupId: 'g1' }] });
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

  it('masks each member own rects when a dynamic verdict has no explicit region', () => {
    const r2 = { x: 70, y: 80, width: 10, height: 10 };
    const m1 = { screenshotId: 'a', screenshotName: 'n', variant: 'v', areaIds: ['a1'], rects: [rect, r2] };
    const m2 = { screenshotId: 'b', screenshotName: 'n', variant: 'v', areaIds: ['a1'], rects: [rect] };
    const s = summarize(file([group({ id: 'g1', finding: finding('dynamic'), members: [m1, m2] })]));
    expect(s.regions).toEqual([
      { screenshotId: 'a', rect, groupId: 'g1' },
      { screenshotId: 'a', rect: r2, groupId: 'g1' },
      { screenshotId: 'b', rect, groupId: 'g1' },
    ]);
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
    expect(data(open)).toMatchObject({ outcome: 'needs_person', proposed_actions: { approve_screenshot_ids: ['ss-chrome', 'ss-firefox'] } });

    const resumed = await registry.call('smartui_get_review_next', REF);
    expect(text(resumed)).toContain('Review resumed');
    expect(data(resumed).progress.reviewed).toBe(1);
  });

  it('reviews the latest build when build_id is left out, and resets on request', async () => {
    const { api, registry } = setup();
    api.latest = { id: 'b', number: 2, name: 'mcp-e2e-changes', status: 'completed', branch: null, isBaseline: false, baselineBuildId: null, partial: false, commitId: null, createdAt: null, category: 'omni', networkErrors: 0, comparisonStrategy: 'smart-ignore' };
    expect(data(await registry.call('smartui_get_review_next', { project_id: 'p' })).build_id).toBe('b');
    expect(data(await registry.call('smartui_clean_local_files', REF)).deleted).toBe(true);
    expect(data(await registry.call('smartui_finish_review', REF)).error.code).toBe('not_found');
  });
});
