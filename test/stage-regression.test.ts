import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_DOM_DIFF_OPTIONS, diffArea, pairElements } from '../src/domain/dom-diff.js';

// These tests are about which changes are found and how they are explained, not about how a long list is cut.
const ALL = { ...DEFAULT_DOM_DIFF_OPTIONS, maxChanges: 1000 };
import { parseElementsData } from '../src/domain/elements.js';
import { labelChange } from '../src/domain/classify.js';
import { explainMoves, explainResizes } from '../src/domain/move-causes.js';

// Real page structure from stage build mcp-e2e-changes (2 Dec 2026): a heading rename, a new banner above the card,
// a 40px narrower sidebar, new price and time, and "Remember me" removed from the login form.
const load = (name: string) => parseElementsData(JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))).elements;

describe('stage account page', () => {
  const pairs = pairElements(load('stage-account-chrome-baseline'), load('stage-account-chrome-current'));
  const changesIn = (area: { x: number; y: number; width: number; height: number }) => diffArea(pairs, area, ALL).changes;

  it('pairs the card although the banner renumbered it in the XPath', () => {
    const card = pairs.find((p) => p.baseline?.elementId === '/html/body/div/main/div');
    expect(card?.current?.elementId).toBe('/html/body/div/main/div[2]');
  });

  it('reports the banner as the only new element and nothing as missing', () => {
    const all = changesIn({ x: 0, y: 0, width: 1280, height: 800 });
    expect(all.filter((c) => c.kind === 'new').map((c) => c.elementId)).toEqual(['/html/body/div/main/div[1]']);
    expect(all.filter((c) => c.kind === 'missing')).toEqual([]);
  });

  it('reports the shifted card and table once each, with their children folded in', () => {
    const moved = changesIn({ x: 0, y: 0, width: 1280, height: 800 }).filter((c) => c.kind === 'moved');
    expect(moved.map((c) => [c.elementId, c.dx, c.dy])).toEqual(
      expect.arrayContaining([
        ['/html/body/div/main/div[2]', -40, 44],
        ['/html/body/div/main/table', -40, 44],
      ]),
    );
    expect(moved.some((c) => c.elementId.startsWith('/html/body/div/main/table/'))).toBe(false);
  });

  it('traces every move to the narrower sidebar and the inserted banner', () => {
    const moved = diffArea(pairs, { x: 0, y: 0, width: 1280, height: 800 }, ALL, { moves: explainMoves(pairs) }).changes.filter((c) => c.kind === 'moved');
    const byId = new Map(moved.map((c) => [c.elementId, c]));
    const causes = (id: string) => byId.get(id)?.causedBy?.map((c) => [c.kind, c.elementId]);

    expect(causes('/html/body/div/main')).toEqual([['resized', '/html/body/div/aside']]);
    expect(byId.get('/html/body/div/main')?.causedBy?.[0]).toMatchObject({ dw: -40 });
    for (const id of ['/html/body/div/main/div[2]', '/html/body/div/main/table']) {
      expect(causes(id)).toEqual(
        expect.arrayContaining([
          ['resized', '/html/body/div/aside'],
          ['new', '/html/body/div/main/div[1]'],
        ]),
      );
      expect(labelChange(byId.get(id)!)).toBe('knock_on');
    }
  });

  it('finds the heading rename and the price and time changes', () => {
    const text = changesIn({ x: 0, y: 0, width: 1280, height: 800 }).filter((c) => c.kind === 'text');
    expect(text.map((c) => [c.before, c.after])).toEqual(
      expect.arrayContaining([
        ['Profile settings', 'Account settings'],
        ['$350', '$870'],
        ['Updated 9th 7:45pm', 'Updated 18th 9:27am'],
      ]),
    );
  });
});

describe('stage resizes', () => {
  const whole = { x: 0, y: 0, width: 1280, height: 1080 };
  const changesOf = (name: string) => {
    const pairs = pairElements(load(`stage-${name}-chrome-baseline`), load(`stage-${name}-chrome-current`));
    return diffArea(pairs, whole, ALL, { moves: explainMoves(pairs), resizes: explainResizes(pairs) }).changes;
  };

  it('keeps the narrower sidebar as a change and folds what it caused into it', () => {
    const resized = new Map(changesOf('account').filter((c) => c.kind === 'resized').map((c) => [c.elementId, c]));
    expect(labelChange(resized.get('/html/body/div/aside')!)).toBe('bug_candidate');
    expect(resized.get('/html/body/div/aside/a[1]')).toMatchObject({ knockOn: true, causedBy: [{ kind: 'resized', elementId: '/html/body/div/aside' }] });
    for (const wrapper of ['/html/body/div', '/html/body/div/main']) expect(labelChange(resized.get(wrapper)!)).toBe('knock_on');
  });

  it('explains the shorter form by the removed label, and drops its matching height restyle', () => {
    const form = changesOf('login').filter((c) => c.elementId === '/html/body/form');
    expect(form.map((c) => c.kind)).toEqual(['resized']);
    expect(form[0]).toMatchObject({ dh: -38, knockOn: true, causedBy: [{ kind: 'missing', text: 'Remember me' }] });
  });
});

describe('stage login page', () => {
  it('reports the removed "Remember me" label as missing', () => {
    const pairs = pairElements(load('stage-login-chrome-baseline'), load('stage-login-chrome-current'));
    const missing = diffArea(pairs, { x: 486, y: 294, width: 124, height: 13 }).changes.filter((c) => c.kind === 'missing');
    expect(missing.map((c) => c.before)).toContain('Remember me');
  });
});
