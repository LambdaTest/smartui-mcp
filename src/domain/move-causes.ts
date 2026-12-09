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
// An inserted or removed element pushes by its own size plus the empty space around it. Its size is known; its
// margins are not captured, so this much is allowed for them. On real pages the space was 16 to 21 pixels.
const SPACING_PX = 48;
// A PDF page is captured at 300 dots per inch and a web page at 96, so the same space is this many times larger.
const DOCUMENT_SCALE = 300 / 96;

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
      const pushers = findCauses(pair, name, own, candidates.get(parentOf(pair.current.elementId)) ?? []);
      causes.push(...pushers.causes);
      // A leftover within rendering drift does not turn an explained move back into a layout break.
      return { delta, explained: (pushers.accountsForIt || Math.abs(own) <= DRIFT_PX) && inherited.explained };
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

// The changes that could have pushed this element along one axis, and whether they are enough to account for how
// far it went. A change pushes only what comes after it in the same column (for a push down or up) or the same row
// (for a push sideways), and only about as far as its own size: a two-pixel line does not move a section 400 pixels.
function findCauses(pair: Matched, axis: Axis, own: number, siblings: readonly Candidate[]): { causes: MoveCause[]; accountsForIt: boolean } {
  const direction = Math.sign(own);
  // A line of PDF text is captured only as wide as its words, though it takes its whole row of the page: it has
  // no column to compare, and two cells of one inserted table row are one row's worth of push, not two.
  const document = pair.current.tag === TEXT_RUN_TAG;
  const scale = document ? DOCUMENT_SCALE : 1;
  const along: Candidate[] = [];
  for (const sibling of siblings) {
    if (sibling.pair === pair) continue;
    const element = sibling.side === 'current' ? pair.current.box : pair.baseline.box;
    if (!before(sibling.box, element, axis) || !(document || sameLane(sibling.box, element, axis))) continue;
    if (pushOf(sibling, axis, scale).direction === direction) along.push(sibling);
  }
  if (along.length === 0) return { causes: [], accountsForIt: false };
  // Only an upper limit: a layout can absorb part of a push (a gap that closes, a row that wraps), but nothing is
  // pushed further than the size of what pushed it.
  const most = (document ? oneFromEachRow(along, axis) : along).reduce((sum, c) => sum + pushOf(c, axis, scale).most, 0);
  return { causes: along.map(strip), accountsForIt: Math.abs(own) <= most + DRIFT_PX };
}

// Candidates that share a line along the axis push together, so only the largest of each line counts.
function oneFromEachRow(candidates: readonly Candidate[], axis: Axis): Candidate[] {
  const start = (c: Candidate) => (axis === 'y' ? c.box.y : c.box.x);
  const size = (c: Candidate) => (axis === 'y' ? c.box.height : c.box.width);
  const rows: Candidate[] = [];
  for (const candidate of [...candidates].sort((a, b) => start(a) - start(b))) {
    const last = rows[rows.length - 1];
    if (last && start(candidate) < start(last) + size(last) - EDGE_TOLERANCE_PX) {
      if (size(candidate) > size(last)) rows[rows.length - 1] = candidate;
    } else {
      rows.push(candidate);
    }
  }
  return rows;
}

// Which way one change pushes what follows it, and the furthest it can: a resize by its change in size, an
// inserted or removed element by its size plus the allowed space around it.
function pushOf(candidate: Candidate, axis: Axis, scale: number): { direction: number; most: number } {
  if (candidate.kind === 'resized') {
    const change = (axis === 'x' ? candidate.dw : candidate.dh) ?? 0;
    return { direction: Math.sign(change), most: Math.abs(change) };
  }
  const size = axis === 'x' ? candidate.box.width : candidate.box.height;
  return { direction: candidate.kind === 'new' ? 1 : -1, most: size + SPACING_PX * scale };
}

// Content pushes what shares its column or row, not what sits beside it in another one.
function sameLane(sibling: Box, element: Box, axis: Axis): boolean {
  return axis === 'y'
    ? sibling.x < element.x + element.width - EDGE_TOLERANCE_PX && element.x < sibling.x + sibling.width - EDGE_TOLERANCE_PX
    : sibling.y < element.y + element.height - EDGE_TOLERANCE_PX && element.y < sibling.y + sibling.height - EDGE_TOLERANCE_PX;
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

const WRAP_TOLERANCE_PX = 2;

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
  const baselineChildren = new Map<string, PageElement[]>();
  for (const p of pairs) {
    if (!p.baseline) continue;
    const parent = parentOf(p.baseline.elementId);
    baselineChildren.set(parent, [...(baselineChildren.get(parent) ?? []), p.baseline]);
  }
  const childPairs = new Map<string, Matched[]>();
  for (const p of matched) {
    const parent = parentOf(p.current.elementId);
    childPairs.set(parent, [...(childPairs.get(parent) ?? []), p]);
  }
  const widthOf = (pair: Matched) => pair.current.box.width - pair.baseline.box.width;

  // The children whose own change sets the width of a container that is only as wide as they make it, or null when
  // its width does not come from them. A child that covers part of the children's stretch sets the width: a narrower
  // sidebar narrows its row. A child that covers all of it passes a change up only if its own width comes from below
  // in the same way, so a chain of wrappers around that row leads down to the sidebar. When every part changed in
  // the same direction, they were squeezed together from outside and none of them started it.
  const below = new Map<Matched, WidthSource | null>();
  const fromBelow = (pair: Matched): WidthSource | null => {
    const known = below.get(pair);
    if (known !== undefined) return known;
    const dw = widthOf(pair);
    const found = ((): WidthSource | null => {
      if (Math.abs(dw) < MIN_PX) return null;
      const before = extentOf(baselineChildren.get(pair.baseline.elementId) ?? []);
      const after = extentOf(currentChildren.get(pair.current.elementId) ?? []);
      if (!before || !after || !wraps(pair, before, after)) return null;
      const scale = pair.current.tag === TEXT_RUN_TAG ? DOCUMENT_SCALE : 1;
      const kids = (children.get(pair.current.elementId) ?? []).filter((c) => c.pair !== pair);
      const spans = (child: Matched) => Math.abs(child.baseline.box.width - before.width) <= WRAP_TOLERANCE_PX && Math.abs(child.current.box.width - after.width) <= WRAP_TOLERANCE_PX;
      const fills = (kid: Candidate) => isMatched(kid.pair) && spans(kid.pair);
      const parts = (childPairs.get(pair.current.elementId) ?? []).filter((child) => !spans(child));
      const squeezed = parts.length > 1 && parts.every((child) => Math.abs(widthOf(child)) >= MIN_PX && Math.sign(widthOf(child)) === Math.sign(dw));
      const setting = kids.filter((kid) => (fills(kid) ? isMatched(kid.pair) && fromBelow(kid.pair) !== null : !squeezed));
      const account = accountFor(dw, setting, 'x', scale);
      if (!account.accountsForIt) return null;
      const drivers = setting.filter((kid) => pushOf(kid, 'x', scale).direction === Math.sign(dw)).flatMap((kid) => (isMatched(kid.pair) ? [kid.pair] : []));
      return { causes: account.causes, drivers };
    })();
    below.set(pair, found);
    return found;
  };

  // Each width change gets one source, and the two directions are never read at once: a container whose width comes
  // from a child follows that child, so the child does not also follow the container. Read both ways, a narrower
  // sidebar and the row around it would each be the other's cause, and no change would be left to start it. A width
  // that can come from above does: the container is asked first, and only a container with no such source of its
  // own is read from below.
  const widthSources = new Map<Matched, WidthSource>();
  const widthSource = (pair: Matched): WidthSource => {
    const known = widthSources.get(pair);
    if (known) return known;
    const dw = widthOf(pair);
    const found = ((): WidthSource => {
      const parent = nearestMatchedAncestor(pair.current.elementId, byCurrentId);
      const parentDw = parent ? widthOf(parent) : 0;
      // A child takes its width from its parent, so it changes by no more than the parent did.
      if (parent && Math.abs(parentDw) >= MIN_PX && Math.sign(parentDw) === Math.sign(dw) && Math.abs(dw) <= Math.abs(parentDw) + DRIFT_PX && !widthSource(parent).drivers.includes(pair)) {
        return { causes: [{ kind: 'resized', ...describe(parent.current), dw: round(parentDw), dh: round(parent.current.box.height - parent.baseline.box.height) }], drivers: [] };
      }
      const upward = fromBelow(pair);
      if (upward) return upward;
      // Or a neighbour in the same row gave up, or took, exactly this much: a sidebar 40px narrower leaves the
      // content beside it 40px wider. Of the two, the narrower one is taken to have started it, so only the other names a cause.
      const neighbour = (children.get(parentOf(pair.current.elementId)) ?? []).find(
        (c) => c.pair !== pair && c.kind === 'resized' && Math.abs((c.dw ?? 0) + dw) <= DRIFT_PX && sameLane(c.box, pair.baseline.box, 'x') && startedBefore(c, pair),
      );
      return neighbour ? { causes: [strip(neighbour)], drivers: [] } : NO_WIDTH_SOURCE;
    })();
    widthSources.set(pair, found);
    return found;
  };
  const explanations = new Map<string, MoveExplanation>();
  for (const pair of matched) {
    const dw = pair.current.box.width - pair.baseline.box.width;
    const dh = pair.current.box.height - pair.baseline.box.height;
    if (Math.abs(dw) < MIN_PX && Math.abs(dh) < MIN_PX) continue;
    const kids = (children.get(pair.current.elementId) ?? []).filter((c) => c.pair !== pair);
    const causes: MoveCause[] = [];
    let explained = true;
    const scale = pair.current.tag === TEXT_RUN_TAG ? DOCUMENT_SCALE : 1;
    if (Math.abs(dh) >= MIN_PX) {
      const growth = accountFor(dh, kids, 'y', scale);
      causes.push(...growth.causes);
      if (!growth.accountsForIt) explained = false;
    }
    if (Math.abs(dw) >= MIN_PX) {
      const source = widthSource(pair);
      causes.push(...source.causes);
      if (source.causes.length === 0) explained = false;
    }
    if (causes.length > 0) explanations.set(pair.current.elementId, { explained, causes: dedupe(causes) });
  }
  return explanations;
}

// What a width change comes from. drivers are the children whose own change set a container's width.
interface WidthSource {
  causes: MoveCause[];
  drivers: Matched[];
}

const NO_WIDTH_SOURCE: WidthSource = { causes: [], drivers: [] };

function isMatched(pair: ElementPair | undefined): pair is Matched {
  return pair !== undefined && pair.baseline !== null && pair.current !== null;
}

// Of two neighbours that traded width, whether this one is the one taken to have started it: the narrower, or the first when they are equal.
function startedBefore(neighbour: Candidate, pair: Matched): boolean {
  if (!isMatched(neighbour.pair)) return true;
  const theirs = neighbour.pair.baseline.box;
  const ours = pair.baseline.box;
  return theirs.width < ours.width || (theirs.width === ours.width && theirs.x < ours.x);
}

// Whether what changed inside a container is enough for how much the container itself changed size: it grows by
// about the size of what was added to it, not by 500 pixels because a child is one pixel taller.
function accountFor(change: number, kids: readonly Candidate[], axis: Axis, scale: number): { causes: MoveCause[]; accountsForIt: boolean } {
  const along = kids.filter((kid) => pushOf(kid, axis, scale).direction === Math.sign(change));
  if (along.length === 0) return { causes: [], accountsForIt: false };
  const most = along.reduce((sum, kid) => sum + pushOf(kid, axis, scale).most, 0);
  return { causes: along.map(strip), accountsForIt: Math.abs(change) <= most + DRIFT_PX };
}

function strip(candidate: Candidate): MoveCause {
  const { box: _box, side: _side, pair: _pair, ...cause } = candidate;
  return cause;
}

interface Extent {
  left: number;
  right: number;
  width: number;
}

// The horizontal stretch a set of children covers together.
function extentOf(kids: readonly PageElement[]): Extent | null {
  if (kids.length === 0) return null;
  const left = Math.min(...kids.map((k) => k.box.x));
  const right = Math.max(...kids.map((k) => k.box.x + k.box.width));
  return { left, right, width: right - left };
}

// A container wraps its children when the space between its edges and theirs is the same before and after: no space
// for a wrapper that paints nothing, its padding for one that does. A container of a fixed size does not keep it,
// because its children do not grow or shrink with it.
function wraps(pair: Matched, before: Extent, after: Extent): boolean {
  const space = (box: Box, extent: Extent) => ({ left: extent.left - box.x, right: box.x + box.width - extent.right });
  const was = space(pair.baseline.box, before);
  const is = space(pair.current.box, after);
  return Math.abs(was.left - is.left) <= WRAP_TOLERANCE_PX && Math.abs(was.right - is.right) <= WRAP_TOLERANCE_PX;
}
