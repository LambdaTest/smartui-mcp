import { describe, expect, it } from 'vitest';
import type { ElementChange } from '../src/domain/dom-diff.js';
import type { PageElement } from '../src/domain/elements.js';
import { proposeRegions, selectorsFor } from '../src/domain/region-proposals.js';

const el = (elementId: string, extra: Partial<PageElement> = {}): PageElement => ({
  elementId,
  tag: 'div',
  attrId: null,
  classes: [],
  text: '',
  box: { x: 10, y: 20, width: 100, height: 30 },
  styles: {},
  state: '',
  ...extra,
});
const change = (elementId: string, extra: Partial<ElementChange> = {}): ElementChange => ({
  kind: 'text',
  elementId,
  tag: 'div',
  box: { x: 10, y: 20, width: 100, height: 30 },
  ...extra,
});
const area = { id: 'a1', rect: { x: 5, y: 15, width: 120, height: 40 }, boxes: [], side: 'current' as const };
const context = { screenshotName: 'Account', regionType: 'ignore' as const, canAnchor: false, image: { width: 1280, height: 800 } };

describe('selectorsFor', () => {
  it('offers id, class and CSS only when they are unique on the page, and always the XPath', () => {
    const price = el('/html/body/div[2]', { attrId: 'balance', classes: ['price', 'big'] });
    const page = [price, el('/html/body/div[3]', { classes: ['big'] }), el('/html/body/div[4]', { attrId: 'other', classes: ['big'] })];
    expect(selectorsFor(price, page)).toEqual([
      { kind: 'id', value: 'balance' },
      { kind: 'class', value: 'price' },
      { kind: 'cssSelector', value: 'div.price.big' },
      { kind: 'xpath', value: '/html/body/div[2]' },
    ]);
  });

  it('skips an id that two elements share', () => {
    const a = el('/html/body/div[1]', { attrId: 'dup' });
    expect(selectorsFor(a, [a, el('/html/body/div[2]', { attrId: 'dup' })])).toEqual([{ kind: 'xpath', value: '/html/body/div[1]' }]);
  });
});

describe('proposeRegions', () => {
  const price = el('/html/body/div[2]', { attrId: 'balance', text: '$870' });

  it('anchors to the element where SmartUI can anchor', () => {
    const { proposals } = proposeRegions([{ area, changes: [change(price.elementId)] }], [price], { ...context, canAnchor: true });
    expect(proposals).toEqual([
      expect.objectContaining({ method: 'anchored_region', rect: { x: 10, y: 20, width: 100, height: 30 }, options: null, snippet: null }),
    ]);
  });

  it('suggests the snapshot options and a snippet where it cannot', () => {
    const { proposals } = proposeRegions([{ area, changes: [change(price.elementId)] }], [price], { ...context, regionType: 'select' });
    expect(proposals[0]).toMatchObject({ method: 'code_change', options: { selectDOM: { id: ['balance'] } } });
    expect(proposals[0]?.snippet).toBe('await smartuiSnapshot(page, "Account", {\n  "selectDOM": {\n    "id": [\n      "balance"\n    ]\n  }\n});');
  });

  it('falls back to the area as pixels without page structure, and for removed or pushed elements', () => {
    expect(proposeRegions([{ area, changes: null }], null, context).proposals[0]).toMatchObject({ method: 'pixel_region', rect: area.rect, selectors: [] });
    const onlyNoise = [change(price.elementId, { kind: 'missing' }), change(price.elementId, { kind: 'moved', knockOn: true })];
    expect(proposeRegions([{ area, changes: onlyNoise }], [price], context).proposals[0]?.method).toBe('pixel_region');
  });

  it('skips regions over half the screenshot or narrower than the dashboard\'s 10 pixels', () => {
    const huge = el('/html/body/main', { box: { x: 0, y: 0, width: 1280, height: 700 } });
    const tiny = el('/html/body/i', { box: { x: 0, y: 0, width: 3, height: 3 } });
    const result = proposeRegions([{ area, changes: [change(huge.elementId), change(tiny.elementId)] }], [huge, tiny], context);
    expect(result.proposals).toEqual([]);
    expect(result.skipped.map((s) => s.reason)).toEqual(['covers more than half of the screenshot', 'narrower or shorter than 10 pixels']);
  });
});
