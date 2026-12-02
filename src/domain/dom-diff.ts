import { depth, isAncestor, type PageElement } from './elements.js';
import { areaOf, intersects, pad } from './geometry.js';
import type { Box } from './types.js';

export const CHANGE_KINDS = ['missing', 'new', 'text', 'moved', 'resized', 'style', 'state'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface ElementChange {
  kind: ChangeKind;
  elementId: string;
  tag: string;
  before?: string;
  after?: string;
  dx?: number;
  dy?: number;
  dw?: number;
  dh?: number;
  styles?: { property: string; before: string; after: string }[];
  descendants?: number;
}

export interface AreaDomDiff {
  changes: ElementChange[];
  truncated: number;
}

export interface DomDiffOptions {
  maxChanges: number;
  areaPadding: number;
  // Elements this many times larger than the area are page wrappers; their size and style changes are noise.
  wrapperRatio: number;
  maxStyleProperties: number;
}

export const DEFAULT_DOM_DIFF_OPTIONS: DomDiffOptions = { maxChanges: 12, areaPadding: 8, wrapperRatio: 4, maxStyleProperties: 5 };

export interface ElementPair {
  baseline: PageElement | null;
  current: PageElement | null;
}

// Pairs elements by XPath, then by HTML id, then by tag and text, so a node that moved in the tree still pairs.
export function pairElements(baseline: readonly PageElement[], current: readonly PageElement[]): ElementPair[] {
  const pairs: ElementPair[] = [];
  const unmatchedCurrent = new Map(current.map((e) => [e.elementId, e]));
  const unmatchedBaseline: PageElement[] = [];
  for (const element of baseline) {
    const match = unmatchedCurrent.get(element.elementId);
    if (match) {
      pairs.push({ baseline: element, current: match });
      unmatchedCurrent.delete(element.elementId);
    } else {
      unmatchedBaseline.push(element);
    }
  }
  const leftovers = pairByKey(unmatchedBaseline, [...unmatchedCurrent.values()], (e) => (e.attrId ? `${e.tag}#${e.attrId}` : null));
  const lastPass = pairByKey(leftovers.baseline, leftovers.current, (e) => (e.text ? `${e.tag}|${e.text}` : null));
  pairs.push(...leftovers.pairs, ...lastPass.pairs);
  pairs.push(...lastPass.baseline.map((e) => ({ baseline: e, current: null })));
  pairs.push(...lastPass.current.map((e) => ({ baseline: null, current: e })));
  return pairs;
}

export function diffArea(pairs: readonly ElementPair[], area: Box, options: DomDiffOptions = DEFAULT_DOM_DIFF_OPTIONS): AreaDomDiff {
  const window = pad(area, options.areaPadding);
  const candidates: ElementChange[] = [];
  for (const pair of pairs) {
    const inArea = (pair.current && intersects(pair.current.box, window)) || (pair.baseline && intersects(pair.baseline.box, window));
    if (!inArea) continue;
    const isWrapper = [pair.current, pair.baseline].some((e) => e && areaOf(e.box) > options.wrapperRatio * areaOf(area));
    candidates.push(...changesFor(pair, isWrapper, options));
  }
  const changes = collapse(candidates);
  return { changes: changes.slice(0, options.maxChanges), truncated: Math.max(0, changes.length - options.maxChanges) };
}

function changesFor(pair: ElementPair, isWrapper: boolean, options: DomDiffOptions): ElementChange[] {
  const { baseline, current } = pair;
  if (baseline && !current) return [{ kind: 'missing', elementId: baseline.elementId, tag: baseline.tag, ...textIf('before', baseline.text) }];
  if (current && !baseline) return [{ kind: 'new', elementId: current.elementId, tag: current.tag, ...textIf('after', current.text) }];
  if (!baseline || !current) return [];

  const base = { elementId: current.elementId, tag: current.tag };
  const changes: ElementChange[] = [];
  if (baseline.text !== current.text) changes.push({ kind: 'text', ...base, before: baseline.text, after: current.text });
  const dx = round(current.box.x - baseline.box.x);
  const dy = round(current.box.y - baseline.box.y);
  if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) changes.push({ kind: 'moved', ...base, dx, dy });
  if (isWrapper) return changes.filter((c) => c.kind === 'text');

  const dw = round(current.box.width - baseline.box.width);
  const dh = round(current.box.height - baseline.box.height);
  if (Math.abs(dw) >= 1 || Math.abs(dh) >= 1) changes.push({ kind: 'resized', ...base, dw, dh });
  const styles = styleChanges(baseline.styles, current.styles).slice(0, options.maxStyleProperties);
  if (styles.length > 0) changes.push({ kind: 'style', ...base, styles });
  if (baseline.state !== current.state) changes.push({ kind: 'state', ...base });
  return changes;
}

// Keeps the change a reader cares about: the outermost moved or added/removed node, and the innermost text change.
function collapse(changes: readonly ElementChange[]): ElementChange[] {
  const byDepth = [...changes].sort((a, b) => depth(a.elementId) - depth(b.elementId));
  const kept: ElementChange[] = [];
  for (const change of byDepth) {
    if (change.kind === 'text') continue;
    const coveredBy = kept.find((k) => isAncestor(k.elementId, change.elementId) && sameEffect(k, change));
    if (coveredBy) coveredBy.descendants = (coveredBy.descendants ?? 0) + 1;
    else kept.push({ ...change });
  }
  const textChanges = changes.filter((c) => c.kind === 'text');
  const innermostText = textChanges.filter((c) => !textChanges.some((o) => o !== c && isAncestor(c.elementId, o.elementId)));
  return [...kept, ...innermostText].sort((a, b) => CHANGE_KINDS.indexOf(a.kind) - CHANGE_KINDS.indexOf(b.kind));
}

function sameEffect(ancestor: ElementChange, change: ElementChange): boolean {
  if (ancestor.kind === 'missing' || ancestor.kind === 'new') return ancestor.kind === change.kind;
  if (ancestor.kind === 'moved' && change.kind === 'moved') return ancestor.dx === change.dx && ancestor.dy === change.dy;
  return false;
}

function pairByKey(baseline: readonly PageElement[], current: readonly PageElement[], key: (e: PageElement) => string | null) {
  const uniqueCurrent = uniqueBy(current, key);
  const uniqueBaseline = uniqueBy(baseline, key);
  const pairs: ElementPair[] = [];
  const pairedCurrent = new Set<PageElement>();
  const restBaseline: PageElement[] = [];
  for (const element of baseline) {
    const k = key(element);
    const match = k && uniqueBaseline.has(k) ? uniqueCurrent.get(k) : undefined;
    if (match && !pairedCurrent.has(match)) {
      pairs.push({ baseline: element, current: match });
      pairedCurrent.add(match);
    } else {
      restBaseline.push(element);
    }
  }
  return { pairs, baseline: restBaseline, current: current.filter((e) => !pairedCurrent.has(e)) };
}

function uniqueBy(elements: readonly PageElement[], key: (e: PageElement) => string | null): Map<string, PageElement> {
  const seen = new Map<string, PageElement | null>();
  for (const element of elements) {
    const k = key(element);
    if (k) seen.set(k, seen.has(k) ? null : element);
  }
  return new Map([...seen].filter((entry): entry is [string, PageElement] => entry[1] !== null));
}

function styleChanges(before: Record<string, string>, after: Record<string, string>) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys]
    .filter((key) => before[key] !== after[key])
    .map((property) => ({ property, before: before[property] ?? '', after: after[property] ?? '' }));
}

function textIf(field: 'before' | 'after', text: string): Partial<ElementChange> {
  return text ? { [field]: text } : {};
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
