import { AREA_MERGE_GAP_PX } from '../constants/index.js';
import type { Area, AreaSide, Box } from './types.js';

export function toAreas(current: readonly Box[], baseline: readonly Box[] = [], gap: number = AREA_MERGE_GAP_PX): Area[] {
  const fromCurrent = groupsOf(current, gap, 'current');
  const baselineOnly = groupsOf(baseline, gap, 'baseline').filter((group) => !fromCurrent.some((c) => isNear(c.rect, group.rect, gap)));
  return inReadingOrder([...fromCurrent, ...baselineOnly]).map((area, index) => ({ id: `a${index + 1}`, ...area }));
}

function groupsOf(boxes: readonly Box[], gap: number, side: AreaSide) {
  return mergeNearby(boxes.filter(hasSize), gap).map((members) => ({ rect: boundingBox(members), boxes: members, side }));
}

// Areas whose tops fall within the first area's upper half share a row, so a few pixels of offset do not reorder a row.
export function inReadingOrder<T extends { rect: Box }>(items: readonly T[]): T[] {
  const byTop = [...items].sort((a, b) => a.rect.y - b.rect.y);
  const rows: T[][] = [];
  for (const item of byTop) {
    const row = rows.at(-1);
    const anchor = row?.[0];
    if (row && anchor && item.rect.y < anchor.rect.y + anchor.rect.height / 2) row.push(item);
    else rows.push([item]);
  }
  return rows.flatMap((row) => row.sort((a, b) => a.rect.x - b.rect.x));
}

export function boundingBox(boxes: readonly Box[]): Box {
  const left = Math.min(...boxes.map((b) => b.x));
  const top = Math.min(...boxes.map((b) => b.y));
  const right = Math.max(...boxes.map((b) => b.x + b.width));
  const bottom = Math.max(...boxes.map((b) => b.y + b.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function isNear(a: Box, b: Box, gap: number): boolean {
  return a.x - gap <= b.x + b.width && b.x - gap <= a.x + a.width && a.y - gap <= b.y + b.height && b.y - gap <= a.y + a.height;
}

function mergeNearby(boxes: readonly Box[], gap: number): Box[][] {
  const groups: Box[][] = boxes.map((box) => [box]);
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const left = groups[i];
        const right = groups[j];
        if (left && right && isNear(boundingBox(left), boundingBox(right), gap)) {
          groups[i] = [...left, ...right];
          groups.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
  }
  return groups;
}

function hasSize(box: Box): boolean {
  return box.width > 0 && box.height > 0;
}
