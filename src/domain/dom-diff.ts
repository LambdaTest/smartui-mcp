import { depth, isAncestor, TEXT_RUN_TAG, type PageElement } from './elements.js';
import { areaOf, intersects, pad } from './geometry.js';
import type { MoveCause, MoveExplanation } from './move-causes.js';
import type { Box } from './types.js';

export const CHANGE_KINDS = ['missing', 'new', 'text', 'moved', 'resized', 'style', 'state'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface ElementChange {
  kind: ChangeKind;
  elementId: string;
  tag: string;
  // Current box, or the baseline box for a missing element; used to place the change in one area.
  box: Box;
  before?: string;
  after?: string;
  dx?: number;
  dy?: number;
  dw?: number;
  dh?: number;
  styles?: { property: string; before: string; after: string }[];
  descendants?: number;
  // For moves: the inserted, removed or resized elements that pushed this one, and whether they account for all of it.
  causedBy?: MoveCause[];
  knockOn?: boolean;
}

export interface AreaDomDiff {
  changes: ElementChange[];
  truncated: number;
}

export interface DomDiffOptions {
  maxChanges: number;
  areaPadding: number;
  // Elements this many times larger than the area are page wrappers; their size, style and state changes are noise.
  wrapperRatio: number;
  maxStyleProperties: number;
}

export const DEFAULT_DOM_DIFF_OPTIONS: DomDiffOptions = { maxChanges: 12, areaPadding: 8, wrapperRatio: 4, maxStyleProperties: 5 };

export { pairElements, type ElementPair } from './pair-elements.js';
import type { ElementPair } from './pair-elements.js';


export function diffArea(
  pairs: readonly ElementPair[],
  area: Box,
  options: DomDiffOptions = DEFAULT_DOM_DIFF_OPTIONS,
  explanations: ChangeExplanations = {},
  side: 'current' | 'baseline' = 'current',
): AreaDomDiff {
  const window = pad(area, options.areaPadding);
  const candidates: ElementChange[] = [];
  for (const pair of pairs) {
    // An area marks pixels on one image, so an element belongs to it by where it is on that image; an element that
    // only used to be there has moved away, and its own change, if any, shows where it is now.
    const placed = side === 'current' ? (pair.current ?? pair.baseline) : (pair.baseline ?? pair.current);
    if (!placed || !intersects(placed.box, window)) continue;
    const isWrapper = [pair.current, pair.baseline].some((e) => e && areaOf(e.box) > options.wrapperRatio * areaOf(area));
    candidates.push(...changesFor(pair, isWrapper, options, explanations));
  }
  const changes = collapse(candidates);
  return { changes: keepWhatMatters(changes, options.maxChanges), truncated: Math.max(0, changes.length - options.maxChanges) };
}

export interface ChangeExplanations {
  moves?: ReadonlyMap<string, MoveExplanation>;
  resizes?: ReadonlyMap<string, MoveExplanation>;
}

const SIZE_PROPERTIES = new Set(['width', 'height', 'min-width', 'min-height', 'max-width', 'max-height']);

function changesFor(pair: ElementPair, isWrapper: boolean, options: DomDiffOptions, explanations: ChangeExplanations): ElementChange[] {
  const { baseline, current } = pair;
  if (baseline && !current) return [{ kind: 'missing', elementId: baseline.elementId, tag: baseline.tag, box: baseline.box, ...textIf('before', baseline.text) }];
  if (current && !baseline) return [{ kind: 'new', elementId: current.elementId, tag: current.tag, box: current.box, ...textIf('after', current.text) }];
  if (!baseline || !current) return [];

  const base = { elementId: current.elementId, tag: current.tag, box: current.box };
  const changes: ElementChange[] = [];
  if (baseline.text !== current.text) changes.push({ kind: 'text', ...base, before: baseline.text, after: current.text });
  const dx = round(current.box.x - baseline.box.x);
  const dy = round(current.box.y - baseline.box.y);
  if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) {
    const explanation = explanations.moves?.get(current.elementId);
    const cause = explanation && explanation.causes.length > 0 ? { causedBy: explanation.causes, knockOn: explanation.explained } : {};
    changes.push({ kind: 'moved', ...base, dx, dy, ...cause });
  }
  // A large block that moved is a real layout change; its size and styles are what churn on page wrappers.
  // A PDF text run's size follows from its text, so only its text and position say anything.
  if (isWrapper || current.tag === TEXT_RUN_TAG) return changes;

  const dw = round(current.box.width - baseline.box.width);
  const dh = round(current.box.height - baseline.box.height);
  const resize = explanations.resizes?.get(current.elementId);
  const resized = Math.abs(dw) >= 1 || Math.abs(dh) >= 1;
  if (resized) {
    const cause = resize && resize.causes.length > 0 ? { causedBy: resize.causes, knockOn: resize.explained } : {};
    changes.push({ kind: 'resized', ...base, dw, dh, ...cause });
  }
  // A size the content explains also shows up as a computed width or height; that restyle is the same change.
  const sizeExplained = resized && resize?.explained === true;
  const styles = styleChanges(baseline.styles, current.styles)
    .filter((s) => !(sizeExplained && SIZE_PROPERTIES.has(s.property)))
    .slice(0, options.maxStyleProperties);
  if (styles.length > 0) changes.push({ kind: 'style', ...base, styles });
  if (baseline.state !== current.state) changes.push({ kind: 'state', ...base });
  return changes;
}

// Keeps the change a reader cares about: the outermost moved or added/removed node, and the innermost text change.
function collapse(changes: readonly ElementChange[]): ElementChange[] {
  const byDepth = [...changes].sort((a, b) => depth(a.elementId) - depth(b.elementId));
  const kept: ElementChange[] = [];
  // Changes that came with text of their own; the rest are containers, which borrow the text inside them.
  const owned = new Set<ElementChange>();
  for (const change of byDepth) {
    if (change.kind === 'text') continue;
    const coveredBy = kept.find((k) => isAncestor(k.elementId, change.elementId) && sameEffect(k, change));
    if (coveredBy) {
      coveredBy.descendants = (coveredBy.descendants ?? 0) + 1;
      if (!owned.has(coveredBy)) addInnerText(coveredBy, change);
    } else {
      const copy = { ...change };
      if (copy.before || copy.after) owned.add(copy);
      kept.push(copy);
    }
  }
  const textChanges = changes.filter((c) => c.kind === 'text');
  const innermostText = textChanges.filter((c) => !textChanges.some((o) => o !== c && isAncestor(c.elementId, o.elementId)));
  return [...kept, ...innermostText].sort((a, b) => CHANGE_KINDS.indexOf(a.kind) - CHANGE_KINDS.indexOf(b.kind));
}

const INNER_TEXT_CHARS = 200;

// A container that appeared or went has no text of its own, so without this a reader sees only "a div is new".
function addInnerText(container: ElementChange, inner: ElementChange): void {
  const field = container.kind === 'missing' ? 'before' : container.kind === 'new' ? 'after' : null;
  const text = field && inner[field];
  if (!field || !text) return;
  const joined = container[field] ? `${container[field]} ${text}` : text;
  container[field] = joined.length > INNER_TEXT_CHARS ? `${joined.slice(0, INNER_TEXT_CHARS - 1)}…` : joined;
}

const LAYOUT_BREAK_PX = 3;

// When a list is cut, neither kind of change may crowd the other out: a dozen changed timestamps must not hide a
// button that moved, nor a dozen moves a changed price. Unexplained moves and content changes take turns; moves
// another change accounts for fill what is left. The kept changes stay in their usual order.
function keepWhatMatters(changes: readonly ElementChange[], limit: number): ElementChange[] {
  if (changes.length <= limit) return [...changes];
  const isBreak = (c: ElementChange) => !c.knockOn && (c.kind === 'moved' || c.kind === 'resized') && [c.dx, c.dy, c.dw, c.dh].some((d) => Math.abs(d ?? 0) > LAYOUT_BREAK_PX);
  const breaks = changes.filter(isBreak);
  const content = changes.filter((c) => !c.knockOn && !isBreak(c));
  const pushed = changes.filter((c) => c.knockOn);
  const kept = new Set<ElementChange>();
  for (let i = 0; kept.size < limit && (i < breaks.length || i < content.length); i++) {
    if (i < content.length) kept.add(content[i]!);
    if (kept.size < limit && i < breaks.length) kept.add(breaks[i]!);
  }
  for (const change of pushed) if (kept.size < limit) kept.add(change);
  return changes.filter((c) => kept.has(c));
}

function sameEffect(ancestor: ElementChange, change: ElementChange): boolean {
  if (ancestor.kind === 'missing' || ancestor.kind === 'new') return ancestor.kind === change.kind;
  if (ancestor.kind === 'moved' && change.kind === 'moved') return ancestor.dx === change.dx && ancestor.dy === change.dy;
  return false;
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
