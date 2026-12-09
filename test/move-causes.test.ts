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
  // An element as the page reports it: its CSS display, and its CSS width, which is its box's unless said otherwise.
  const as = (display: string, element: PageElement, cssWidth = element.box.width): PageElement => ({ ...element, styles: { display, position: 'static', width: `${cssWidth}px` } });
  const main = '/html/body/main';
  const row = `${main}/div`;
  const origin = { label: 'bug_candidate', causedBy: [] };
  const follows = (cause: string) => ({ label: 'knock_on', causedBy: [cause] });

  describe('a sidebar 100px narrower in an inline row, with the form beside it sliding left', () => {
    const page = (sidebar: number, rowAt = 64, pad = 0) => [
      as('block', el(main, 0, 0, 1000, 600)),
      as('inline-flex', el(row, rowAt, 92, sidebar + 320 + 2 * pad, 300)),
      as('block', el(`${row}/div`, rowAt + pad, 92, sidebar, 300, 'Order summary')),
      as('block', el(`${row}/div/p`, rowAt + pad + 20, 112, sidebar - 40, 20, 'Team plan')),
      as('block', el(`${row}/form`, rowAt + pad + sidebar, 92, 320, 300)),
    ];

    it('names the sidebar as the change that started it, not as a knock-on of the row it sits in', () => {
      const changes = changesIn(page(352), page(252));
      expect(changes.get(`resized ${row}/div`)).toEqual(origin);
      expect(changes.get(`resized ${row}`)).toEqual(follows(`${row}/div`));
      expect(changes.get(`moved ${row}/form`)).toEqual(follows(`${row}/div`));
      // What is inside the sidebar takes its width from it.
      expect(changes.get(`resized ${row}/div/p`)).toEqual(follows(`${row}/div`));
    });

    it('does so when the row has padding around its children', () => {
      const changes = changesIn(page(352, 48, 16), page(252, 48, 16));
      expect(changes.get(`resized ${row}/div`)).toEqual(origin);
      expect(changes.get(`resized ${row}`)).toEqual(follows(`${row}/div`));
    });

    it('does so when the form beside it is a pixel narrower as well', () => {
      const after = page(252).map((e) => (e.elementId === `${row}/form` ? { ...e, box: { ...e.box, width: 319 } } : e.elementId === row ? { ...e, box: { ...e.box, width: 571 } } : e));
      expect(changesIn(page(352), after).get(`resized ${row}/div`)).toEqual(origin);
    });

    it('does so through inline wrappers around the row, and when the diff area leaves the wrappers out', () => {
      const wrap = `${main}/section`;
      const inner = `${wrap}/div`;
      const nested = (sidebar: number) => [
        as('block', el(main, 0, 0, 1000, 600)),
        as('inline-block', el(wrap, 64, 92, sidebar + 320, 300)),
        as('inline-flex', el(inner, 64, 92, sidebar + 320, 300)),
        as('block', el(`${inner}/div`, 64, 92, sidebar, 300, 'Order summary')),
        as('block', el(`${inner}/form`, 64 + sidebar, 92, 320, 300)),
      ];
      const changes = changesIn(nested(352), nested(252));
      expect(changes.get(`resized ${inner}/div`)).toEqual(origin);
      expect(changes.get(`resized ${inner}`)).toEqual(follows(`${inner}/div`));
      expect(changes.get(`resized ${wrap}`)).toEqual(follows(inner));
      // The strip the sidebar gave up: the wrappers are too large for it and are not reported, yet a change still starts it.
      const pairs = pairElements(nested(352), nested(252));
      const strip = diffArea(pairs, { x: 316, y: 92, width: 100, height: 300 }, undefined, { moves: explainMoves(pairs), resizes: explainResizes(pairs) }).changes;
      expect([...new Set(strip.filter((c) => labelChange(c) !== 'knock_on').map((c) => c.elementId))]).toEqual([`${inner}/div`]);
    });
  });

  describe('a block container made narrower', () => {
    // The container has a width of its own; the fixed icon keeps its size and the flexible text gives up the difference.
    const card = (width: number) => [
      as('block', el('/html/body', 0, 0, 1200, 800)),
      as('block', el(main, 0, 0, width, 600)),
      as('flex', el(row, 0, 0, width, 40)),
      as('block', el(`${row}/img`, 0, 0, 40, 40)),
      as('block', el(`${row}/p`, 40, 0, width - 40, 40, 'A long line of text')),
    ];

    it('is the change that started it, and what is inside follows it down', () => {
      const changes = changesIn(card(1000), card(900));
      expect(changes.get(`resized ${main}`)).toEqual(origin);
      expect(changes.get(`resized ${row}`)).toEqual(follows(main));
      expect(changes.get(`resized ${row}/p`)).toEqual(follows(row));
    });

    it('is the start when its children did not change with it', () => {
      const before = [as('block', el(main, 0, 0, 1000, 600)), as('block', el(row, 0, 0, 800, 300)), as('block', el(`${row}/div`, 0, 0, 300, 300, 'Menu'))];
      const after = [as('block', el(main, 0, 0, 1000, 600)), as('block', el(row, 0, 0, 700, 300)), as('block', el(`${row}/div`, 0, 0, 300, 300, 'Menu'))];
      expect(changesIn(before, after).get(`resized ${row}`)).toEqual(origin);
    });
  });

  it('reads a wrapper that is captured as the union of its children as following them, whatever its display', () => {
    // A full-width flex row that paints nothing: its CSS width stays 1280px while its captured box grows with the content.
    const layout = (content: number) => [
      as('flex', el('/html/body/div', 0, 0, 260 + content, 600), 1280),
      as('block', el('/html/body/div/aside', 0, 0, 260, 600)),
      as('block', el('/html/body/div/main', 260, 0, content, 600, 'Content')),
    ];
    const changes = changesIn(layout(520), layout(900));
    expect(changes.get('resized /html/body/div/main')).toEqual(origin);
    expect(changes.get('resized /html/body/div')).toEqual(follows('/html/body/div/main'));
  });

  it('takes a dialog, a table cell or a flex item narrowed with a flexible child inside as the start, since their styles do not say they wrap it', () => {
    const box = (display: string, position: string, width: number) => [
      as('block', el(main, 0, 0, 1000, 600)),
      { ...as(display, el(row, 100, 100, width, 200)), styles: { display, position, width: `${width}px` } },
      as('block', el(`${row}/img`, 100, 100, 40, 40)),
      as('block', el(`${row}/p`, 140, 100, width - 40, 40, 'A long line of text')),
    ];
    for (const [display, position] of [['block', 'fixed'], ['block', 'absolute'], ['table-cell', 'static'], ['flex', 'static']] as const) {
      const changes = changesIn(box(display, position, 300), box(display, position, 240));
      expect(changes.get(`resized ${row}`), `${display} ${position}`).toEqual(origin);
      expect(changes.get(`resized ${row}/p`), `${display} ${position}`).toEqual(follows(row));
    }
  });

  it('reads an inline wrapper around one child as following the child', () => {
    const pair = (width: number) => [as('block', el(main, 0, 0, 1000, 600)), as('inline-block', el(row, 100, 100, width, 50)), as('inline', el(`${row}/span`, 100, 100, width, 50, 'Label'))];
    const changes = changesIn(pair(400), pair(350));
    expect(changes.get(`resized ${row}/span`)).toEqual(origin);
    expect(changes.get(`resized ${row}`)).toEqual(follows(`${row}/span`));
  });

  it('names one of two neighbours that traded width as the start: the narrower', () => {
    // A fixed layout 1000 wide: the sidebar loses 40px and the content beside it takes them.
    const layout = (aside: number) => [as('flex', el('/html/body/div', 0, 0, 1000, 600)), as('block', el('/html/body/div/aside', 0, 0, aside, 600)), as('block', el('/html/body/div/main', aside, 0, 1000 - aside, 600))];
    const changes = changesIn(layout(260), layout(220));
    expect(changes.get('resized /html/body/div/aside')).toEqual(origin);
    expect(changes.get('resized /html/body/div/main')).toEqual(follows('/html/body/div/aside'));
  });

  it('falls back on the boxes for a capture without styles, where only an exact union of the children counts as a wrapper', () => {
    const before = [el(main, 0, 0, 1000, 600), el(row, 64, 92, 672, 300), el(`${row}/div`, 64, 92, 352, 300, 'Order summary'), el(`${row}/form`, 416, 92, 320, 300)];
    const after = [el(main, 0, 0, 1000, 600), el(row, 64, 92, 572, 300), el(`${row}/div`, 64, 92, 252, 300, 'Order summary'), el(`${row}/form`, 316, 92, 320, 300)];
    const changes = changesIn(before, after);
    expect(changes.get(`resized ${row}/div`)).toEqual(origin);
    expect(changes.get(`resized ${row}`)).toEqual(follows(`${row}/div`));
  });
});
