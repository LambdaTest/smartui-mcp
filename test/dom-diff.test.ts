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

  it('leaves ambiguous text matches unpaired', () => {
    const pairs = pairElements([el('/a/p[1]', [0, 0, 1, 1], { text: 'x' })], [el('/b/p[1]', [0, 0, 1, 1], { text: 'x' }), el('/b/p[2]', [0, 0, 1, 1], { text: 'x' })]);
    expect(pairs.filter((p) => p.baseline && p.current)).toHaveLength(0);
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

  it.each([
    ['9th 7:45pm', '18th 9:27am', true],
    ['Jan 1st 2024', 'Mar 23rd 2025', true],
    ['%7', '%9', true],
    ['1,200.50 USD', '980 USD', true],
    ['Complete', 'Pending', false],
    ['Updated 3 min ago', 'Updated by Sam', false],
    ['10 items', '10 items', false],
  ] as const)('%s vs %s -> %s', (before, after, expected) => {
    expect(isSamePattern(before, after)).toBe(expected);
  });
});
