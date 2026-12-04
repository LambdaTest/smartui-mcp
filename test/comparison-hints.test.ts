import { describe, expect, it } from 'vitest';
import { comparisonHints } from '../src/domain/comparison-hints.js';
import type { Area } from '../src/domain/types.js';

const area = (width: number, height: number): Area => ({ id: 'a1', rect: { x: 0, y: 0, width, height }, boxes: [], side: 'current' });
const base = { screenshotName: 'Fares', areas: [area(50, 50)], image: { width: 1000, height: 1000 } };

describe('comparisonHints', () => {
  it('suggests Smart Ignore when a strict build reports knock-on moves', () => {
    const [hint] = comparisonHints({ ...base, source: 'strict', labels: ['needs_verdict', 'knock_on', 'knock_on'] });
    expect(hint).toMatchObject({ kind: 'use_smart_ignore', how: { config_file: '.smartui.json', add: { smartIgnore: true }, snippet: '"smartIgnore": true' } });
    expect(hint?.reason).toContain('2 element(s) only moved');
  });

  it('suggests Smart Ignore when one strict area covers much of the screenshot', () => {
    const [hint] = comparisonHints({ ...base, source: 'strict', labels: [], areas: [area(1000, 400)] });
    expect(hint?.reason).toContain('covers 40% of the screenshot');
  });

  it('never suggests Smart Ignore to a build that already uses it', () => {
    expect(comparisonHints({ ...base, source: 'smart_ignore', labels: ['knock_on'], areas: [area(1000, 900)] })).toEqual([]);
  });

  it('suggests layout comparison for pages full of changing values, with the snapshot option', () => {
    const [hint] = comparisonHints({ ...base, source: 'smart_ignore', labels: ['dynamic_candidate', 'dynamic_candidate', 'dynamic_candidate', 'needs_verdict'] });
    expect(hint).toMatchObject({
      kind: 'use_layout_comparison',
      how: { snapshot_options: { ignoreType: ['layout'] }, snippet: 'await smartuiSnapshot(page, "Fares", {"ignoreType":["layout"]});' },
    });
  });

  it('stays quiet for a couple of changing values among real changes', () => {
    expect(comparisonHints({ ...base, source: 'smart_ignore', labels: ['dynamic_candidate', 'dynamic_candidate', 'needs_verdict', 'needs_verdict'] })).toEqual([]);
  });
});
