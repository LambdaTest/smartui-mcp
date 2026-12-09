import { describe, expect, it } from 'vitest';
import { labelChange } from '../src/domain/classify.js';
import { diffArea, pairElements } from '../src/domain/dom-diff.js';
import type { PageElement } from '../src/domain/elements.js';
import { explainMoves, explainResizes } from '../src/domain/move-causes.js';

const el = (elementId: string, x: number, y: number, width = 100, height = 20, text = ''): PageElement => ({
  elementId,
  tag: elementId.split('/').pop()!.replace(/\[\d+\]$/, ''),
  attrId: null,
  classes: [],
  text,
  box: { x, y, width, height },
  styles: {},
  state: '',
});

const page = { x: 0, y: 0, width: 1000, height: 1000 };
const movesIn = (baseline: PageElement[], current: PageElement[]) => {
  const pairs = pairElements(baseline, current);
  return diffArea(pairs, page, undefined, { moves: explainMoves(pairs) }).changes.filter((c) => c.kind === 'moved');
};

describe('explainMoves', () => {
  it('blames a removed element for what moved up after it', () => {
    const [moved] = movesIn(
      [el('/html/body/main', 0, 0, 500, 300), el('/html/body/main/p[1]', 0, 0, 500, 40, 'Notice'), el('/html/body/main/p[2]', 0, 50, 500, 20, 'Body')],
      [el('/html/body/main', 0, 0, 500, 300), el('/html/body/main/p', 0, 0, 500, 20, 'Body')],
    );
    expect(moved).toMatchObject({ dy: -50, knockOn: true, causedBy: [{ kind: 'missing', text: 'Notice' }] });
    expect(labelChange(moved!)).toBe('knock_on');
  });

  it('leaves a move with nothing before it to blame as a bug candidate', () => {
    const [moved] = movesIn(
      [el('/html/body/main', 0, 0, 500, 300), el('/html/body/main/button', 10, 100, 80, 30, 'Buy')],
      [el('/html/body/main', 0, 0, 500, 300), el('/html/body/main/button', 60, 100, 80, 30, 'Buy')],
    );
    expect(moved?.causedBy).toBeUndefined();
    expect(labelChange(moved!)).toBe('bug_candidate');
  });

  it('does not blame a sibling whose change points the other way', () => {
    const [moved] = movesIn(
      [el('/html/body/main', 0, 0, 500, 300), el('/html/body/main/h2', 0, 0, 500, 40), el('/html/body/main/p', 0, 50, 500, 20, 'Body')],
      [el('/html/body/main', 0, 0, 500, 300), el('/html/body/main/h2', 0, 0, 500, 30), el('/html/body/main/p', 0, 80, 500, 20, 'Body')],
    );
    expect(moved?.knockOn).toBeUndefined();
    expect(labelChange(moved!)).toBe('bug_candidate');
  });

  it('keeps a move that is only partly explained as a bug candidate, with the cause it did find', () => {
    const [moved] = movesIn(
      [el('/html/body/main', 0, 0, 500, 300), el('/html/body/main/p', 0, 50, 500, 20, 'Body')],
      [
        el('/html/body/main', 0, 0, 500, 300),
        el('/html/body/main/div', 0, 0, 500, 30, 'Banner'),
        el('/html/body/main/p', 40, 80, 500, 20, 'Body'),
      ],
    );
    expect(moved).toMatchObject({ knockOn: false, causedBy: [{ kind: 'new', text: 'Banner' }] });
    expect(labelChange(moved!)).toBe('bug_candidate');
  });

  it("lets a child that moved with its parent inherit the parent's cause", () => {
    const explanations = explainMoves(
      pairElements(
        [el('/html/body/aside', 0, 0, 200, 500), el('/html/body/main', 200, 0, 500, 500), el('/html/body/main/p', 220, 10, 100, 20, 'Body')],
        [el('/html/body/aside', 0, 0, 160, 500), el('/html/body/main', 160, 0, 500, 500), el('/html/body/main/p', 180, 10, 100, 20, 'Body')],
      ),
    );
    expect(explanations.get('/html/body/main/p')).toEqual({ explained: true, causes: [expect.objectContaining({ kind: 'resized', elementId: '/html/body/aside', dw: -40 })] });
  });
});

describe('explainResizes', () => {
  const changesIn = (baseline: PageElement[], current: PageElement[]) => {
    const pairs = pairElements(baseline, current);
    const changes = diffArea(pairs, page, undefined, { moves: explainMoves(pairs), resizes: explainResizes(pairs) }).changes;
    return new Map(changes.map((c) => [`${c.kind} ${c.elementId}`, { label: labelChange(c), causedBy: (c.causedBy ?? []).map((cause) => cause.elementId) }]));
  };
  const row = '/html/body/main/div';

  it('names a narrower sidebar as the change that started it, not as a knock-on of the row it sits in', () => {
    // A row that is only as wide as its children: the sidebar loses 100px, the form beside it slides left, the row shrinks.
    const before = [el('/html/body/main', 0, 0, 1000, 600), el(row, 64, 92, 672, 300), el(`${row}/div`, 64, 92, 352, 300, 'Order summary'), el(`${row}/form`, 416, 92, 320, 300)];
    const after = [el('/html/body/main', 0, 0, 1000, 600), el(row, 64, 92, 572, 300), el(`${row}/div`, 64, 92, 252, 300, 'Order summary'), el(`${row}/form`, 316, 92, 320, 300)];
    const changes = changesIn(before, after);
    expect(changes.get(`resized ${row}/div`)).toEqual({ label: 'bug_candidate', causedBy: [] });
    expect(changes.get(`resized ${row}`)).toEqual({ label: 'knock_on', causedBy: [`${row}/div`] });
    expect(changes.get(`moved ${row}/form`)).toEqual({ label: 'knock_on', causedBy: [`${row}/div`] });
  });

  it('finds the sidebar through a wrapper around its row, and when the diff area leaves the wrappers out', () => {
    const wrap = '/html/body/main/section';
    const inner = `${wrap}/div`;
    const before = [el('/html/body/main', 0, 0, 1000, 600), el(wrap, 64, 92, 672, 300), el(inner, 64, 92, 672, 300), el(`${inner}/div`, 64, 92, 352, 300, 'Order summary'), el(`${inner}/form`, 416, 92, 320, 300)];
    const after = [el('/html/body/main', 0, 0, 1000, 600), el(wrap, 64, 92, 572, 300), el(inner, 64, 92, 572, 300), el(`${inner}/div`, 64, 92, 252, 300, 'Order summary'), el(`${inner}/form`, 316, 92, 320, 300)];
    const changes = changesIn(before, after);
    expect(changes.get(`resized ${inner}/div`)).toEqual({ label: 'bug_candidate', causedBy: [] });
    expect(changes.get(`resized ${inner}`)).toEqual({ label: 'knock_on', causedBy: [`${inner}/div`] });
    expect(changes.get(`resized ${wrap}`)).toEqual({ label: 'knock_on', causedBy: [inner] });
    // The strip the sidebar gave up: the wrappers are too large for it and are not reported, yet a change still starts it.
    const pairs = pairElements(before, after);
    const strip = diffArea(pairs, { x: 316, y: 92, width: 100, height: 300 }, undefined, { moves: explainMoves(pairs), resizes: explainResizes(pairs) }).changes;
    expect(strip.filter((c) => labelChange(c) !== 'knock_on').map((c) => c.elementId)).toEqual([`${inner}/div`]);
  });

  it('finds the sidebar in a row that has padding around its children', () => {
    const before = [el('/html/body/main', 0, 0, 1000, 600), el(row, 48, 92, 704, 300), el(`${row}/div`, 64, 92, 352, 300, 'Order summary'), el(`${row}/form`, 416, 92, 320, 300)];
    const after = [el('/html/body/main', 0, 0, 1000, 600), el(row, 48, 92, 604, 300), el(`${row}/div`, 64, 92, 252, 300, 'Order summary'), el(`${row}/form`, 316, 92, 320, 300)];
    const changes = changesIn(before, after);
    expect(changes.get(`resized ${row}/div`)).toEqual({ label: 'bug_candidate', causedBy: [] });
    expect(changes.get(`resized ${row}`)).toEqual({ label: 'knock_on', causedBy: [`${row}/div`] });
  });

  it('names a container of a fixed size as the start when its children did not change with it', () => {
    const before = [el('/html/body/main', 0, 0, 1000, 600), el(row, 0, 0, 800, 300), el(`${row}/div`, 0, 0, 300, 300, 'Menu')];
    const after = [el('/html/body/main', 0, 0, 1000, 600), el(row, 0, 0, 700, 300), el(`${row}/div`, 0, 0, 300, 300, 'Menu')];
    expect(changesIn(before, after).get(`resized ${row}`)).toEqual({ label: 'bug_candidate', causedBy: [] });
  });

  it('lets what is inside the sidebar follow it', () => {
    const before = [el(row, 64, 92, 672, 300), el(`${row}/div`, 64, 92, 352, 300), el(`${row}/div/p`, 84, 112, 312, 20, 'Team plan'), el(`${row}/form`, 416, 92, 320, 300)];
    const after = [el(row, 64, 92, 572, 300), el(`${row}/div`, 64, 92, 252, 300), el(`${row}/div/p`, 84, 112, 212, 20, 'Team plan'), el(`${row}/form`, 316, 92, 320, 300)];
    const changes = changesIn(before, after);
    expect(changes.get(`resized ${row}/div`)?.label).toBe('bug_candidate');
    expect(changes.get(`resized ${row}/div/p`)).toEqual({ label: 'knock_on', causedBy: [`${row}/div`] });
  });

  it('names a wrapper around one child as the start, and the child as following it', () => {
    const before = [el('/html/body/main', 0, 0, 1000, 600), el(row, 100, 100, 400, 50), el(`${row}/span`, 100, 100, 400, 50, 'Label')];
    const after = [el('/html/body/main', 0, 0, 1000, 600), el(row, 100, 100, 350, 50), el(`${row}/span`, 100, 100, 350, 50, 'Label')];
    const changes = changesIn(before, after);
    expect(changes.get(`resized ${row}`)).toEqual({ label: 'bug_candidate', causedBy: [] });
    expect(changes.get(`resized ${row}/span`)).toEqual({ label: 'knock_on', causedBy: [row] });
  });

  it('names one of two neighbours that traded width as the start: the narrower', () => {
    // A fixed layout 1000 wide: the sidebar loses 40px and the content beside it takes them.
    const before = [el('/html/body/div', 0, 0, 1000, 600), el('/html/body/div/aside', 0, 0, 260, 600), el('/html/body/div/main', 260, 0, 740, 600)];
    const after = [el('/html/body/div', 0, 0, 1000, 600), el('/html/body/div/aside', 0, 0, 220, 600), el('/html/body/div/main', 220, 0, 780, 600)];
    const changes = changesIn(before, after);
    expect(changes.get('resized /html/body/div/aside')).toEqual({ label: 'bug_candidate', causedBy: [] });
    expect(changes.get('resized /html/body/div/main')).toEqual({ label: 'knock_on', causedBy: ['/html/body/div/aside'] });
  });

  it('still lets a width that comes from above flow down through a row', () => {
    const before = [el('/html/body/main', 0, 0, 800, 600), el(row, 0, 0, 800, 300), el(`${row}/div`, 0, 0, 400, 300), el(`${row}/form`, 400, 0, 400, 300)];
    const after = [el('/html/body/main', 0, 0, 700, 600), el(row, 0, 0, 700, 300), el(`${row}/div`, 0, 0, 350, 300), el(`${row}/form`, 350, 0, 350, 300)];
    const changes = changesIn(before, after);
    expect(changes.get('resized /html/body/main')).toEqual({ label: 'bug_candidate', causedBy: [] });
    expect(changes.get(`resized ${row}`)).toEqual({ label: 'knock_on', causedBy: ['/html/body/main'] });
    expect(changes.get(`resized ${row}/div`)).toEqual({ label: 'knock_on', causedBy: [row] });
  });
});
