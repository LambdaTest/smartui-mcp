import { isSamePattern } from '../domain/classify.js';
import type { ElementPair } from '../domain/dom-diff.js';
import type { PageElement } from '../domain/elements.js';

const MAX_ALIGNMENT_CELLS = 4_000_000;
const MIN_WORD_OVERLAP = 0.5;

// A PDF has no stable element ids, so pages are paired like a text diff: identical lines are aligned in reading order,
// and between two aligned lines an old and a new line are the same line edited when their wording mostly matches.
export function pairTextElements(baseline: readonly PageElement[], current: readonly PageElement[]): ElementPair[] {
  const anchors = alignIdentical(baseline, current);
  const pairs: ElementPair[] = [];
  let b = 0;
  let c = 0;
  for (const [nextB, nextC] of [...anchors, [baseline.length, current.length] as const]) {
    pairs.push(...pairGap(baseline.slice(b, nextB), current.slice(c, nextC)));
    if (nextB < baseline.length && nextC < current.length) pairs.push({ baseline: baseline[nextB]!, current: current[nextC]! });
    b = nextB + 1;
    c = nextC + 1;
  }
  return pairs;
}

function pairGap(baseline: readonly PageElement[], current: readonly PageElement[]): ElementPair[] {
  const pairs: ElementPair[] = [];
  let next = 0;
  for (const old of baseline) {
    const match = current.findIndex((candidate, index) => index >= next && isEdited(old.text, candidate.text));
    if (match === -1) {
      pairs.push({ baseline: old, current: null });
      continue;
    }
    for (const added of current.slice(next, match)) pairs.push({ baseline: null, current: added });
    pairs.push({ baseline: old, current: current[match]! });
    next = match + 1;
  }
  for (const added of current.slice(next)) pairs.push({ baseline: null, current: added });
  return pairs;
}

function isEdited(before: string, after: string): boolean {
  if (isSamePattern(before, after)) return true;
  const a = new Set(words(before));
  const b = new Set(words(after));
  if (a.size === 0 || b.size === 0) return false;
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared / Math.max(a.size, b.size) >= MIN_WORD_OVERLAP;
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9$%.,]+/).filter(Boolean);
}

// Longest common subsequence on the text; index pairs of the lines that are identical on both pages, in order.
function alignIdentical(baseline: readonly PageElement[], current: readonly PageElement[]): (readonly [number, number])[] {
  const n = baseline.length;
  const m = current.length;
  if (n === 0 || m === 0 || n * m > MAX_ALIGNMENT_CELLS) return [];
  const width = m + 1;
  const lengths = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[i * width + j] =
        baseline[i]!.text === current[j]!.text ? lengths[(i + 1) * width + j + 1]! + 1 : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const anchors: (readonly [number, number])[] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (baseline[i]!.text === current[j]!.text) anchors.push([i++, j++] as const);
    else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) i++;
    else j++;
  }
  return anchors;
}
