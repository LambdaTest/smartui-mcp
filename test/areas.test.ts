import { describe, expect, it } from 'vitest';
import { boundingBox, isNear, toAreas } from '../src/domain/areas.js';

describe('toAreas', () => {
  it('returns nothing for no boxes', () => {
    expect(toAreas([])).toEqual([]);
  });

  it('merges boxes within the gap and keeps far ones apart', () => {
    const areas = toAreas(
      [
        { x: 100, y: 100, width: 50, height: 20 },
        { x: 160, y: 100, width: 40, height: 20 },
        { x: 600, y: 500, width: 10, height: 10 },
      ],
      [],
      24,
    );
    expect(areas).toEqual([
      { id: 'a1', rect: { x: 100, y: 100, width: 100, height: 20 }, boxes: expect.any(Array), side: 'current' },
      { id: 'a2', rect: { x: 600, y: 500, width: 10, height: 10 }, boxes: expect.any(Array), side: 'current' },
    ]);
    expect(areas[0]?.boxes).toHaveLength(2);
  });

  it('merges chains transitively', () => {
    const areas = toAreas(
      [
        { x: 0, y: 0, width: 10, height: 10 },
        { x: 30, y: 0, width: 10, height: 10 },
        { x: 60, y: 0, width: 10, height: 10 },
      ],
      [],
      24,
    );
    expect(areas).toHaveLength(1);
    expect(areas[0]?.rect).toEqual({ x: 0, y: 0, width: 70, height: 10 });
  });

  it('numbers areas in reading order', () => {
    const areas = toAreas([
      { x: 500, y: 400, width: 10, height: 10 },
      { x: 10, y: 400, width: 10, height: 10 },
      { x: 300, y: 10, width: 10, height: 10 },
    ]);
    expect(areas.map((a) => [a.id, a.rect.x, a.rect.y])).toEqual([
      ['a1', 300, 10],
      ['a2', 10, 400],
      ['a3', 500, 400],
    ]);
  });

  it('keeps a row together when its tops differ by a few pixels', () => {
    const areas = toAreas([
      { x: 440, y: 140, width: 241, height: 201 },
      { x: 800, y: 140, width: 241, height: 201 },
      { x: 82, y: 142, width: 237, height: 197 },
      { x: 80, y: 460, width: 241, height: 201 },
    ]);
    expect(areas.map((a) => a.rect.x)).toEqual([82, 440, 800, 80]);
  });

  it('adds baseline-only areas for content that was only removed, but not where the current side already has one', () => {
    const areas = toAreas([{ x: 100, y: 100, width: 50, height: 20 }], [
      { x: 110, y: 105, width: 20, height: 10 },
      { x: 486, y: 294, width: 10, height: 1 },
      { x: 507, y: 295, width: 77, height: 12 },
    ]);
    expect(areas.map((a) => [a.id, a.side, a.rect])).toEqual([
      ['a1', 'current', { x: 100, y: 100, width: 50, height: 20 }],
      ['a2', 'baseline', { x: 486, y: 294, width: 98, height: 13 }],
    ]);
  });

  it('drops empty boxes', () => {
    expect(toAreas([{ x: 1, y: 1, width: 0, height: 5 }])).toEqual([]);
  });
});

describe('geometry', () => {
  it('bounds a set of boxes', () => {
    expect(boundingBox([{ x: 5, y: 5, width: 5, height: 5 }, { x: 0, y: 8, width: 2, height: 10 }])).toEqual({ x: 0, y: 5, width: 10, height: 13 });
  });

  it('treats boxes exactly one gap apart as near', () => {
    expect(isNear({ x: 0, y: 0, width: 10, height: 10 }, { x: 34, y: 0, width: 10, height: 10 }, 24)).toBe(true);
    expect(isNear({ x: 0, y: 0, width: 10, height: 10 }, { x: 35, y: 0, width: 10, height: 10 }, 24)).toBe(false);
  });
});
