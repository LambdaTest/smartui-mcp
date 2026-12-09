import type { ElementChange } from './dom-diff.js';

export const CHANGE_LABELS = ['bug_candidate', 'dynamic_candidate', 'minor_drift', 'needs_verdict', 'knock_on'] as const;
export type ChangeLabel = (typeof CHANGE_LABELS)[number];

// Moves and size changes over this many pixels are visible layout breaks; up to this, sub-pixel rounding and
// anti-aliasing shift elements between runs without anyone seeing it.
export const DRIFT_LIMIT_PX = 3;

export function labelChange(change: ElementChange): ChangeLabel {
  switch (change.kind) {
    case 'moved':
      if (change.knockOn) return 'knock_on';
      return exceeds(change.dx, change.dy) ? 'bug_candidate' : 'minor_drift';
    case 'resized':
      if (change.knockOn) return 'knock_on';
      return exceeds(change.dw, change.dh) ? 'bug_candidate' : 'minor_drift';
    case 'text':
      return isSamePattern(change.before ?? '', change.after ?? '') ? 'dynamic_candidate' : 'needs_verdict';
    default:
      return 'needs_verdict';
  }
}

// Text that keeps its shape while its numbers change (prices, counts, dates, times) usually varies run to run.
export function isSamePattern(before: string, after: string): boolean {
  if (before === after || !/\d/.test(before) || !/\d/.test(after)) return false;
  return skeleton(before) === skeleton(after);
}

const MONTHS = /\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/gi;
const WEEKDAYS = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/gi;

function skeleton(text: string): string {
  return text
    .toLowerCase()
    .replace(MONTHS, '<month>')
    .replace(WEEKDAYS, '<day>')
    .replace(/\b(am|pm)\b|(?<=\d)(am|pm)\b/g, '<ampm>')
    .replace(/\d+([.,]\d+)*/g, '#')
    .replace(/#(st|nd|rd|th)\b/g, '#<ord>');
}

function exceeds(...deltas: (number | undefined)[]): boolean {
  return deltas.some((d) => Math.abs(d ?? 0) > DRIFT_LIMIT_PX);
}
