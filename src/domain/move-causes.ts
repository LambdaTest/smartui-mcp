import type { ElementPair } from './dom-diff.js';
import { TEXT_RUN_TAG, type PageElement } from './elements.js';
import type { Box } from './types.js';

export interface MoveCause {
  kind: 'new' | 'missing' | 'resized';
  elementId: string;
  tag: string;
  text?: string;
  dw?: number;
  dh?: number;
}

export interface MoveExplanation {
  // True when every part of the move is accounted for by a cause, through the element's own siblings or its parents'.
  explained: boolean;
  causes: MoveCause[];
}

type Axis = 'x' | 'y';
type Matched = { baseline: PageElement; current: PageElement };

interface AxisResult {
  delta: number;
  explained: boolean;
}

interface Explanation {
  x: AxisResult;
  y: AxisResult;
  causes: MoveCause[];
}

interface Candidate extends MoveCause {
  // Box on the side where its position means something: current for new and resized, baseline for missing.
  box: Box;
  side: 'baseline' | 'current';
  // The pair a resize belongs to. Ids cannot tell an element from its cause: a removed element's id is often the
  // very id the element after it has now (renumbered XPaths, PDF line numbers).
  pair?: ElementPair;
}

const MIN_PX = 1;
const DRIFT_PX = 3;
const EDGE_TOLERANCE_PX = 1;

// An inserted banner pushes down everything after it, so a move is first measured against the parent's own move and
// then attributed to a sibling before it that was inserted, removed or resized in the same direction. Parent resizes
// are never a cause: a container's box is the union of its children, so a child that broke out would explain itself.
export function explainMoves(pairs: readonly ElementPair[]): Map<string, MoveExplanation> {
  const matched = pairs.filter((p): p is Matched => p.baseline !== null && p.current !== null);
  const byCurrentId = new Map(matched.map((p) => [p.current.elementId, p]));
  const byBaselineId = new Map(matched.map((p) => [p.baseline.elementId, p]));
  const candidates = siblingCandidates(pairs, byBaselineId);
  const memo = new Map<Matched, Explanation>();

  const explain = (pair: Matched): Explanation => {
    const known = memo.get(pair);
    if (known) return known;
    const parent = nearestMatchedAncestor(pair.current.elementId, byCurrentId);
    const fromParent = parent ? explain(parent) : null;
    const causes: MoveCause[] = [];
    const axis = (name: Axis): AxisResult => {
      const delta = pair.current.box[name] - pair.baseline.box[name];
      const inherited = fromParent?.[name] ?? { delta: 0, explained: true };
      if (Math.abs(inherited.delta) >= MIN_PX) causes.push(...(fromParent?.causes ?? []));
      const own = delta - inherited.delta;
      if (Math.abs(own) < MIN_PX) return { delta, explained: inherited.explained };
      const cause = findCause(pair, name, own, candidates.get(parentOf(pair.current.elementId)) ?? []);
      if (cause) causes.push(cause);
      // A leftover within rendering drift does not turn an explained move back into a layout break.
      return { delta, explained: (cause !== null || Math.abs(own) <= DRIFT_PX) && inherited.explained };
    };
    const result = { x: axis('x'), y: axis('y'), causes: [] as MoveCause[] };
    result.causes = dedupe(causes);
    memo.set(pair, result);
    return result;
  };

  const explanations = new Map<string, MoveExplanation>();
  for (const pair of matched) {
    const result = explain(pair);
    if (Math.abs(result.x.delta) < MIN_PX && Math.abs(result.y.delta) < MIN_PX) continue;
    explanations.set(pair.current.elementId, { explained: result.causes.length > 0 && result.x.explained && result.y.explained, causes: result.causes });
  }
  return explanations;
}

function siblingCandidates(pairs: readonly ElementPair[], byBaselineId: Map<string, Matched>): Map<string, Candidate[]> {
  const byParent = new Map<string, Candidate[]>();
  const add = (parentId: string, candidate: Candidate) => byParent.set(parentId, [...(byParent.get(parentId) ?? []), candidate]);
  for (const pair of pairs) {
    const { baseline, current } = pair;
    // A text run's width follows from its words; it pushes nothing.
    if (baseline && current && current.tag === TEXT_RUN_TAG) continue;
    if (current && !baseline) {
      add(parentOf(current.elementId), { kind: 'new', ...describe(current), box: current.box, side: 'current' });
    } else if (baseline && !current) {
      // A removed element's parent is found through its baseline parent's counterpart, since the XPaths may be renumbered.
      const parentId = byBaselineId.get(parentOf(baseline.elementId))?.current.elementId ?? parentOf(baseline.elementId);
      add(parentId, { kind: 'missing', ...describe(baseline), box: baseline.box, side: 'baseline' });
    } else if (baseline && current) {
      const dw = current.box.width - baseline.box.width;
      const dh = current.box.height - baseline.box.height;
      if (Math.abs(dw) >= MIN_PX || Math.abs(dh) >= MIN_PX) {
        add(parentOf(current.elementId), { kind: 'resized', ...describe(current), dw: round(dw), dh: round(dh), box: baseline.box, side: 'baseline', pair });
      }
    }
  }
  return byParent;
}

function findCause(pair: Matched, axis: Axis, own: number, siblings: readonly Candidate[]): MoveCause | null {
  for (const sibling of siblings) {
    if (sibling.pair === pair) continue;
    const element = sibling.side === 'current' ? pair.current.box : pair.baseline.box;
    if (!before(sibling.box, element, axis)) continue;
    const push = sibling.kind === 'new' ? 1 : sibling.kind === 'missing' ? -1 : Math.sign((axis === 'x' ? sibling.dw : sibling.dh) ?? 0);
    if (push !== 0 && push === Math.sign(own)) {
      return strip(sibling);
    }
  }
  return null;
}

// Only a sibling that ends before the element starts on that axis can push it in normal flow.
function before(sibling: Box, element: Box, axis: Axis): boolean {
  return axis === 'y'
    ? sibling.y + sibling.height <= element.y + EDGE_TOLERANCE_PX
    : sibling.x + sibling.width <= element.x + EDGE_TOLERANCE_PX;
}

function nearestMatchedAncestor(elementId: string, byCurrentId: Map<string, Matched>): Matched | null {
  for (let id = parentOf(elementId); id.length > 0; id = parentOf(id)) {
    const pair = byCurrentId.get(id);
    if (pair) return pair;
  }
  return null;
}

function describe(element: PageElement): Pick<MoveCause, 'elementId' | 'tag' | 'text'> {
  return { elementId: element.elementId, tag: element.tag, ...(element.text ? { text: element.text } : {}) };
}

function dedupe(causes: readonly MoveCause[]): MoveCause[] {
  const seen = new Set<string>();
  return causes.filter((c) => {
    const key = `${c.kind}|${c.elementId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function parentOf(elementId: string): string {
  return elementId.slice(0, elementId.lastIndexOf('/'));
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

const UNION_TOLERANCE_PX = 2;

// Heights flow up (a container grows with what is inserted into it) and widths flow down (children take their
// parent's width), so a resize is explained by a same-direction change of a child for height, of the parent for
// width, or of a child for width when the container's box is only the union of its children's boxes.
export function explainResizes(pairs: readonly ElementPair[]): Map<string, MoveExplanation> {
  const matched = pairs.filter((p): p is Matched => p.baseline !== null && p.current !== null);
  const byCurrentId = new Map(matched.map((p) => [p.current.elementId, p]));
  const byBaselineId = new Map(matched.map((p) => [p.baseline.elementId, p]));
  const children = siblingCandidates(pairs, byBaselineId);
  const currentChildren = new Map<string, PageElement[]>();
  for (const p of pairs) {
    if (!p.current) continue;
    const parent = parentOf(p.current.elementId);
    currentChildren.set(parent, [...(currentChildren.get(parent) ?? []), p.current]);
  }
  const explanations = new Map<string, MoveExplanation>();
  for (const pair of matched) {
    const dw = pair.current.box.width - pair.baseline.box.width;
    const dh = pair.current.box.height - pair.baseline.box.height;
    if (Math.abs(dw) < MIN_PX && Math.abs(dh) < MIN_PX) continue;
    const kids = (children.get(pair.current.elementId) ?? []).filter((c) => c.pair !== pair);
    const causes: MoveCause[] = [];
    let explained = true;
    if (Math.abs(dh) >= MIN_PX) {
      const cause = kids.find((c) => pushes(c, 'y') === Math.sign(dh));
      if (cause) causes.push(strip(cause));
      else explained = false;
    }
    if (Math.abs(dw) >= MIN_PX) {
      const parent = nearestMatchedAncestor(pair.current.elementId, byCurrentId);
      const parentDw = parent ? parent.current.box.width - parent.baseline.box.width : 0;
      const fromParent = parent && Math.abs(parentDw) >= MIN_PX && Math.sign(parentDw) === Math.sign(dw);
      const union = isUnionOf(pair.current.box, currentChildren.get(pair.current.elementId) ?? []);
      const fromChild = union ? kids.find((c) => pushes(c, 'x') === Math.sign(dw)) : undefined;
      if (fromParent) causes.push({ kind: 'resized', ...describe(parent.current), dw: round(parentDw), dh: round(parent.current.box.height - parent.baseline.box.height) });
      else if (fromChild) causes.push(strip(fromChild));
      else explained = false;
    }
    if (causes.length > 0) explanations.set(pair.current.elementId, { explained, causes: dedupe(causes) });
  }
  return explanations;
}

function pushes(candidate: Candidate, axis: Axis): number {
  if (candidate.kind === 'new') return 1;
  if (candidate.kind === 'missing') return -1;
  return Math.sign((axis === 'x' ? candidate.dw : candidate.dh) ?? 0);
}

function strip(candidate: Candidate): MoveCause {
  const { box: _box, side: _side, pair: _pair, ...cause } = candidate;
  return cause;
}

// A wrapper that paints nothing itself is captured as the union of its children; padding or a fixed size breaks that.
function isUnionOf(box: Box, kids: readonly PageElement[]): boolean {
  if (kids.length === 0) return false;
  const left = Math.min(...kids.map((k) => k.box.x));
  const right = Math.max(...kids.map((k) => k.box.x + k.box.width));
  return Math.abs(left - box.x) <= UNION_TOLERANCE_PX && Math.abs(right - (box.x + box.width)) <= UNION_TOLERANCE_PX;
}
