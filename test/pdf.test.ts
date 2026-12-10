import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { labelChange } from '../src/domain/classify.js';
import { diffArea } from '../src/domain/dom-diff.js';
import { explainMoves } from '../src/domain/move-causes.js';
import { pairTextElements } from '../src/pdf/pair-text.js';
import { toTextElements, UnpdfTextReader, type TextRun } from '../src/pdf/pdf-text.js';
import { planGroups } from '../src/review/planning.js';
import { screenshot } from './helpers/fixtures.js';

const run = (text: string, x: number, baseline: number, width = text.length * 10, height = 20): TextRun => ({ text, x, baseline, top: baseline - height, width, height });
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}.pdf`, import.meta.url));
const PAGE = { x: 0, y: 0, width: 2482, height: 3512 };

describe('toTextElements', () => {
  it('joins runs on one line, splits table cells, and numbers elements in reading order', () => {
    const elements = toTextElements([
      run('Amount', 800, 200),
      run('Balance', 100, 100, 70),
      run('due:', 176, 101, 40),
      run('Date', 100, 200),
    ]);
    expect(elements.map((e) => [e.elementId, e.text, e.box.x])).toEqual([
      ['/pdf/text[1]', 'Balance due:', 100],
      ['/pdf/text[2]', 'Date', 100],
      ['/pdf/text[3]', 'Amount', 800],
    ]);
    expect(elements[0]?.box).toEqual({ x: 100, y: 80, width: 116, height: 21 });
  });
});

describe('PDF text of the statement fixtures', () => {
  const reader = new UnpdfTextReader();
  const changesOn = async (page: number) => {
    const [before, after] = await Promise.all([reader.pageElements(fixture('statement-baseline'), page), reader.pageElements(fixture('statement-current'), page)]);
    const pairs = pairTextElements(before!, after!);
    return diffArea(pairs, PAGE, { maxChanges: 50, areaPadding: 0, wrapperRatio: 4, maxStyleProperties: 5 }, { moves: explainMoves(pairs) }).changes;
  };

  it('reads text in page-image pixels and returns null past the last page', async () => {
    const elements = await reader.pageElements(fixture('statement-current'), 1);
    expect(elements?.[0]).toMatchObject({ text: 'Account statement', tag: 'text' });
    expect(elements?.[0]?.box.x).toBeGreaterThan(200);
    expect(await reader.pageElements(fixture('statement-current'), 3)).toBeNull();
  });

  it('finds the edits, additions and the lines they pushed on page 1', async () => {
    const changes = await changesOn(1);
    const of = (kind: string) => changes.filter((c) => c.kind === kind);
    expect(of('text').map((c) => [c.before, c.after])).toEqual(
      expect.arrayContaining([
        ['Monthly statement', 'Account statement'],
        ['Balance due: $350.00', 'Balance due: $870.00'],
      ]),
    );
    expect(of('new').map((c) => c.after)).toEqual(['Payment is overdue. Please pay within 7 days.', '18 Nov', 'Late fee', '$520.00']);
    expect(of('missing')).toEqual([]);
    expect(of('resized')).toEqual([]);
    expect(of('moved').length).toBeGreaterThan(5);
    expect(of('moved').every((c) => labelChange(c) === 'knock_on')).toBe(true);
  });

  it('blames the removed line on page 2 for the line that took its number', async () => {
    const changes = await changesOn(2);
    expect(changes.filter((c) => c.kind === 'missing').map((c) => c.before)).toEqual(['Late payments may incur a fee of 2% per month.']);
    const moved = changes.filter((c) => c.kind === 'moved');
    expect(moved).toHaveLength(2);
    for (const change of moved) expect(change).toMatchObject({ knockOn: true, causedBy: [{ kind: 'missing' }] });
  });
});

describe('review groups for PDF pages', () => {
  it('judges the same footer edit on every page once', () => {
    const footer = (page: number) => ({
      kind: 'text' as const,
      elementId: `/pdf/text[${10 + page}]`,
      before: `Generated on 9 November 2026 · Page ${page} of 2`,
      after: `Generated on 18 November 2026 · Page ${page} of 2`,
      label: 'dynamic_candidate' as const,
    });
    const area = { id: 'a1', rect: { x: 0, y: 0, width: 10, height: 10 }, boxes: [], side: 'current' as const };
    const page = (n: number) => ({
      screenshot: screenshot({ id: `p${n}`, name: `statement.pdf#${n}`, document: { name: 'statement.pdf', page: n } }),
      variant: `page ${n}`,
      areas: [{ area, changes: [footer(n)] }],
    });
    const { groups } = planGroups([page(1), page(2)], 60);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members.map((m) => m.variant)).toEqual(['page 1', 'page 2']);
  });
});
