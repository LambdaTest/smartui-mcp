import { describe, expect, it } from 'vitest';
import { labelChange } from '../src/domain/classify.js';
import { diffArea, pairElements } from '../src/domain/dom-diff.js';
import type { PageElement } from '../src/domain/elements.js';
import { explainMoves } from '../src/domain/move-causes.js';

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
