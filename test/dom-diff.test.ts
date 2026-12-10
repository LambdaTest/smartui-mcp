import { describe, expect, it } from 'vitest';
import { elementsKeyForImage } from '../src/domain/artefact-path.js';
import { isSamePattern, labelChange } from '../src/domain/classify.js';
import { diffArea, pairElements } from '../src/domain/dom-diff.js';
import { parseElementsData, type PageElement } from '../src/domain/elements.js';

function el(elementId: string, box: [number, number, number, number], extra: Partial<PageElement> = {}): PageElement {
  const [x, y, width, height] = box;
  return { elementId, tag: elementId.split('/').pop()!.replace(/\[.*/, ''), attrId: null, classes: [], text: '', box: { x, y, width, height }, styles: {}, state: '[]', ...extra };
}

const AREA = { x: 100, y: 100, width: 200, height: 40 };
const B = { x: 0, y: 0, width: 1, height: 1 };
const plain = (changes: readonly { box: unknown }[]) => changes.map(({ box: _box, ...rest }) => rest);

describe('parseElementsData', () => {
  it('reads the v1 envelope and moves boxes into screenshot pixels', () => {
    const { elements } = parseElementsData({
      version: 1,
      capture: { type: 'element', rect: { x: 50, y: 400, width: 300, height: 200 } },
      elements: [{ elementId: '/html/body/h1', tagName: 'H1', id: 'title', classes: ['hero', ' lead '], textContent: '  Profile\n settings ', box: { x: 60, y: 410, width: 100, height: 30 } }],
    });
    expect(elements).toEqual([
      { elementId: '/html/body/h1', tag: 'h1', attrId: 'title', classes: ['hero', 'lead'], text: 'Profile settings', box: { x: 10, y: 10, width: 100, height: 30 }, styles: {}, state: '[null,null,null]' },
    ]);
  });

  it('reads the older bare array as whole-page coordinates', () => {
    const { elements } = parseElementsData([{ elementId: '/html/body/p', tagName: 'P', box: { x: 5, y: 6, width: 7, height: 8 } }]);
    expect(elements[0]?.box).toEqual({ x: 5, y: 6, width: 7, height: 8 });
  });

  it('skips nodes without an id or a size, and junk input', () => {
    expect(parseElementsData([{ tagName: 'P', box: { x: 0, y: 0, width: 5, height: 5 } }, { elementId: '/a', box: { x: 0, y: 0, width: 0, height: 5 } }]).elements).toEqual([]);
    expect(parseElementsData('nope').elements).toEqual([]);
  });
});

describe('elementsKeyForImage', () => {
  it('follows the comparison service rule for CLI and SDK screenshots', () => {
    expect(elementsKeyForImage('org-1/p/b/base-screenshots/home_chrome_1920x0.png')).toBe('org-1/p/b/elementsData/home_chrome_1920x0.json');
    expect(elementsKeyForImage('org-1/p/b/ss-42.png')).toBe('org-1/p/b/elementsData/ss-42.json');
    expect(elementsKeyForImage(null)).toBeNull();
  });
});

describe('pairElements', () => {
  it('pairs by XPath, then HTML id, then tag and text', () => {
    const pairs = pairElements(
      [el('/html/body/h1', [0, 0, 1, 1]), el('/html/body/div[1]/button', [0, 0, 1, 1], { attrId: 'buy' }), el('/html/body/div[2]/p', [0, 0, 1, 1], { text: 'Total' })],
      [el('/html/body/h1', [0, 0, 1, 1]), el('/html/body/div[3]/button', [0, 0, 1, 1], { attrId: 'buy' }), el('/html/body/div[4]/p', [0, 0, 1, 1], { text: 'Total' })],
    );
    expect(pairs.every((p) => p.baseline && p.current)).toBe(true);
  });

  it('lines repeated siblings up in order, so one more of the same is one added', () => {
    const pairs = pairElements([el('/a/p[1]', [0, 0, 1, 1], { text: 'x' })], [el('/b/p[1]', [0, 0, 1, 1], { text: 'x' }), el('/b/p[2]', [0, 0, 1, 1], { text: 'x' })]);
    expect(pairs.filter((p) => p.baseline && p.current).map((p) => p.current?.elementId)).toEqual(['/b/p[1]']);
    expect(pairs.filter((p) => !p.baseline).map((p) => p.current?.elementId)).toEqual(['/b/p[2]']);
  });
});

// An XPath is a position: one insertion or removal renumbers every sibling after it, so paths repeat across builds
// on different elements. These pages have no ids to fall back on.
describe('pairElements when siblings are renumbered', () => {
  const main = el('/html/body/main', [0, 0, 400, 300]);
  const p = (n: number, text: string) => el(`/html/body/main/p[${n}]`, [0, n * 40, 400, 30], { tag: 'p', text });
  const li = (n: number, text: string) => el(`/html/body/main/li[${n}]`, [0, n * 40, 400, 30], { tag: 'li', text });
  const matched = (pairs: ReturnType<typeof pairElements>) => pairs.filter((x) => x.baseline && x.current).map((x) => [x.baseline!.text, x.current!.text]);
  const added = (pairs: ReturnType<typeof pairElements>) => pairs.filter((x) => !x.baseline).map((x) => x.current!.text);
  const removed = (pairs: ReturnType<typeof pairElements>) => pairs.filter((x) => !x.current).map((x) => x.baseline!.text);

  it('reports an inserted first sibling as the one new element', () => {
    const pairs = pairElements([main, p(1, 'Alpha'), p(2, 'Beta')], [main, p(1, 'Sale ends today'), p(2, 'Alpha'), p(3, 'Beta')]);
    expect(matched(pairs)).toEqual([['', ''], ['Alpha', 'Alpha'], ['Beta', 'Beta']]);
    expect(added(pairs)).toEqual(['Sale ends today']);
    expect(removed(pairs)).toEqual([]);
  });

  it('reports a removed first row as the one missing element', () => {
    const pairs = pairElements([main, li(1, 'Visa 1111'), li(2, 'Visa 2222'), li(3, 'Visa 3333')], [main, li(1, 'Visa 2222'), li(2, 'Visa 3333')]);
    expect(matched(pairs)).toEqual([['', ''], ['Visa 2222', 'Visa 2222'], ['Visa 3333', 'Visa 3333']]);
    expect(removed(pairs)).toEqual(['Visa 1111']);
    expect(added(pairs)).toEqual([]);
  });

  it('matches containers by what is inside them, not by their number', () => {
    const card = (n: number, label: string) => [el(`/html/body/main/div[${n}]`, [0, n * 40, 400, 30]), el(`/html/body/main/div[${n}]/span`, [0, n * 40, 100, 30], { tag: 'span', text: label })];
    const banner = el('/html/body/main/div[1]', [0, 0, 400, 30], { text: 'Sale ends today' });
    const pairs = pairElements([main, ...card(1, 'Balance'), ...card(2, 'Limit')], [main, banner, ...card(2, 'Balance'), ...card(3, 'Limit')]);
    expect(added(pairs)).toEqual(['Sale ends today']);
    expect(pairs.find((x) => x.baseline?.text === 'Balance')?.current?.elementId).toBe('/html/body/main/div[2]/span');
    expect(pairs.find((x) => x.baseline?.elementId === '/html/body/main/div[2]')?.current?.elementId).toBe('/html/body/main/div[3]');
    expect(removed(pairs)).toEqual([]);
  });

  it('still sees an edit in place as a text change', () => {
    const pairs = pairElements([main, p(1, 'Alpha'), p(2, 'Your plan renews on 3 March'), p(3, 'Gamma')], [main, p(1, 'Alpha'), p(2, 'Your plan renews on 9 April'), p(3, 'Gamma')]);
    expect(matched(pairs)).toContainEqual(['Your plan renews on 3 March', 'Your plan renews on 9 April']);
    expect(added(pairs)).toEqual([]);
    expect(removed(pairs)).toEqual([]);
  });

  it('separates an insertion from an edit next to it', () => {
    const pairs = pairElements([main, p(1, 'Total due 350 dollars'), p(2, 'Footer')], [main, p(1, 'New notice'), p(2, 'Total due 870 dollars'), p(3, 'Footer')]);
    expect(matched(pairs)).toContainEqual(['Total due 350 dollars', 'Total due 870 dollars']);
    expect(added(pairs)).toEqual(['New notice']);
  });

  it('treats a sibling replaced by something unrelated as changed in place', () => {
    const pairs = pairElements([main, p(1, 'Alpha'), p(2, 'Old terms apply'), p(3, 'Gamma')], [main, p(1, 'Alpha'), p(2, 'Completely different wording'), p(3, 'Gamma')]);
    expect(matched(pairs)).toContainEqual(['Old terms apply', 'Completely different wording']);
  });

  it('does not pair an element with a different tag that took its path', () => {
    const pairs = pairElements([main, el('/html/body/main/div', [0, 0, 400, 30], { tag: 'div', text: 'Card' })], [main, el('/html/body/main/div', [0, 0, 400, 30], { tag: 'table', text: 'Rows' })]);
    expect(removed(pairs)).toEqual(['Card']);
    expect(added(pairs)).toEqual(['Rows']);
  });

  it('follows a block that moved into another container by its unique text', () => {
    const side = el('/html/body/aside', [400, 0, 200, 300], { tag: 'aside' });
    const pairs = pairElements(
      [main, el('/html/body/main/p', [0, 0, 400, 30], { tag: 'p', text: 'Need help? Call us' }), side],
      [main, side, el('/html/body/aside/p', [400, 0, 200, 30], { tag: 'p', text: 'Need help? Call us' })],
    );
    expect(pairs.find((x) => x.baseline?.text === 'Need help? Call us')?.current?.elementId).toBe('/html/body/aside/p');
  });

  it('keeps an id match even when everything around it moved', () => {
    const pairs = pairElements(
      [main, el('/html/body/main/div[1]', [0, 0, 400, 30], { attrId: 'balance', text: '$350' }), p(1, 'Alpha')],
      [main, p(1, 'Notice'), p(2, 'Alpha'), el('/html/body/main/div[4]', [0, 120, 400, 30], { attrId: 'balance', text: 'a completely different string' })],
    );
    expect(pairs.find((x) => x.baseline?.attrId === 'balance')?.current?.elementId).toBe('/html/body/main/div[4]');
  });

  it('stays quick on a long list with one row removed', () => {
    const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => li(i + 1, `Order ${from + i}`));
    const started = Date.now();
    const pairs = pairElements([main, ...rows(1, 1500)], [main, ...rows(2, 1499)]);
    expect(removed(pairs)).toEqual(['Order 1']);
    expect(added(pairs)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('diffArea', () => {
  it('reports the innermost text change only', () => {
    const pairs = pairElements(
      [el('/html/body/main', [100, 100, 200, 40], { text: 'Profile settings' }), el('/html/body/main/h1', [100, 100, 200, 40], { text: 'Profile settings' })],
      [el('/html/body/main', [100, 100, 200, 40], { text: 'Account settings' }), el('/html/body/main/h1', [100, 100, 200, 40], { text: 'Account settings' })],
    );
    expect(plain(diffArea(pairs, AREA).changes)).toEqual([
      { kind: 'text', elementId: '/html/body/main/h1', tag: 'h1', before: 'Profile settings', after: 'Account settings' },
    ]);
  });

  it('reports a moved block once, not each child that moved with it', () => {
    const pairs = pairElements(
      [el('/html/body/aside', [100, 100, 100, 40]), el('/html/body/aside/a', [110, 110, 20, 10])],
      [el('/html/body/aside', [60, 100, 100, 40]), el('/html/body/aside/a', [70, 110, 20, 10])],
    );
    const { changes } = diffArea(pairs, { x: 50, y: 100, width: 250, height: 40 });
    expect(plain(changes)).toEqual([{ kind: 'moved', elementId: '/html/body/aside', tag: 'aside', dx: -40, dy: 0, descendants: 1 }]);
  });

  it('reports a removed subtree by its root', () => {
    const pairs = pairElements([el('/html/body/form/label', [110, 110, 80, 14], { text: 'Remember Me' }), el('/html/body/form/label/input', [110, 110, 14, 14])], []);
    expect(plain(diffArea(pairs, AREA).changes)).toEqual([
      { kind: 'missing', elementId: '/html/body/form/label', tag: 'label', before: 'Remember Me', descendants: 1 },
    ]);
  });

  it('places an element in an area by where it is on that area\'s image', () => {
    // The price moved 44px down and changed; its old position overlaps the area of a banner inserted above it.
    const pairs = pairElements([el('/html/body/p', [110, 105, 50, 20], { text: '$350' })], [el('/html/body/p', [110, 149, 50, 20], { text: '$870' })]);
    expect(diffArea(pairs, AREA).changes).toEqual([]);
    expect(diffArea(pairs, AREA, undefined, undefined, 'baseline').changes.map((c) => c.kind)).toEqual(['text', 'moved']);
  });

  it('ignores elements outside the area and size noise on page wrappers', () => {
    const pairs = pairElements(
      [el('/html/body', [0, 0, 1600, 4000]), el('/html/body/footer', [0, 3000, 1600, 100], { text: 'a' })],
      [el('/html/body', [0, 0, 1600, 4100]), el('/html/body/footer', [0, 3100, 1600, 100], { text: 'b' })],
    );
    expect(plain(diffArea(pairs, AREA).changes)).toEqual([]);
  });

  it('caps the number of changes and counts the rest', () => {
    const baseline = Array.from({ length: 20 }, (_, i) => el(`/html/body/p[${i}]`, [110 + i, 110, 5, 5], { text: `${i}` }));
    const current = baseline.map((e) => ({ ...e, text: `${e.text}!` }));
    const result = diffArea(pairElements(baseline, current), AREA);
    expect(result.changes).toHaveLength(12);
    expect(result.truncated).toBe(8);
  });

  it('lists changed style properties', () => {
    const pairs = pairElements([el('/html/body/b', [110, 110, 20, 10], { styles: { color: 'red', 'font-size': '12px' } })], [el('/html/body/b', [110, 110, 20, 10], { styles: { color: 'blue', 'font-size': '12px' } })]);
    expect(plain(diffArea(pairs, AREA).changes)).toEqual([{ kind: 'style', elementId: '/html/body/b', tag: 'b', styles: [{ property: 'color', before: 'red', after: 'blue' }] }]);
  });
});

describe('labelChange', () => {
  it('flags moves and resizes over 3px', () => {
    expect(labelChange({ kind: 'moved', elementId: '/a', tag: 'a', box: B, dx: 0, dy: 44 })).toBe('bug_candidate');
    expect(labelChange({ kind: 'moved', elementId: '/a', tag: 'a', box: B, dx: 2, dy: -3 })).toBe('minor_drift');
    expect(labelChange({ kind: 'resized', elementId: '/a', tag: 'a', box: B, dw: 0, dh: 4 })).toBe('bug_candidate');
  });

  it('marks same-pattern text as dynamic and other text as needing a verdict', () => {
    expect(labelChange({ kind: 'text', elementId: '/a', tag: 'a', box: B, before: '$350', after: '$870' })).toBe('dynamic_candidate');
    expect(labelChange({ kind: 'text', elementId: '/a', tag: 'a', box: B, before: 'Profile', after: 'Account' })).toBe('needs_verdict');
    expect(labelChange({ kind: 'missing', elementId: '/a', tag: 'a', box: B })).toBe('needs_verdict');
  });

  it('tells the same pattern with other values from different words', () => {
    for (const [before, after, expected] of [
      ['9th 7:45pm', '18th 9:27am', true],
      ['Jan 1st 2024', 'Mar 23rd 2025', true],
      ['%7', '%9', true],
      ['1,200.50 USD', '980 USD', true],
      ['Complete', 'Pending', false],
      ['Updated 3 min ago', 'Updated by Sam', false],
      ['10 items', '10 items', false],
    ] as const) expect(isSamePattern(before, after), `${before} vs ${after}`).toBe(expected);
  });
});

describe('a container that appeared or went', () => {
  const AREA_ALL = { x: 0, y: 0, width: 400, height: 200 };
  const banner = [
    el('/html/body/div[1]', [10, 10, 300, 80]),
    el('/html/body/div[1]/h2', [10, 10, 300, 30], { text: 'Maintenance tonight' }),
    el('/html/body/div[1]/div', [10, 40, 300, 50]),
    el('/html/body/div[1]/div/p', [10, 40, 300, 20], { text: 'From 10pm to 11pm.' }),
  ];
  const rest = [el('/html/body', [0, 0, 400, 200])];

  it('is reported with the text inside it, added or removed', () => {
    const { changes } = diffArea(pairElements(rest, [...rest, ...banner]), AREA_ALL);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: 'new', elementId: '/html/body/div[1]', after: 'Maintenance tonight From 10pm to 11pm.', descendants: 3 });
    expect(diffArea(pairElements([...rest, ...banner], rest), AREA_ALL).changes[0]).toMatchObject({ kind: 'missing', before: 'Maintenance tonight From 10pm to 11pm.' });
  });

  it('keeps its own text when it has some, and long text is cut', () => {
    const own = [el('/html/body/p', [10, 10, 300, 30], { text: 'Own words' }), el('/html/body/p/span', [10, 10, 50, 30], { text: 'inner' })];
    expect(diffArea(pairElements(rest, [...rest, ...own]), AREA_ALL).changes[0]).toMatchObject({ after: 'Own words' });
    const long = [el('/html/body/div[1]', [10, 10, 300, 80]), ...[1, 2, 3, 4].map((n) => el(`/html/body/div[1]/p[${n}]`, [10, 10 + n * 15, 300, 15], { text: 'x'.repeat(80) + n }))];
    const after = diffArea(pairElements(rest, [...rest, ...long]), AREA_ALL).changes[0]!.after!;
    expect(after).toHaveLength(200);
    expect(after.endsWith('…')).toBe(true);
  });
});
