import { isSamePattern } from './classify.js';
import type { PageElement } from './elements.js';

export interface ElementPair {
  baseline: PageElement | null;
  current: PageElement | null;
}

const MAX_ALIGNMENT_CELLS = 4_000_000;
const MIN_SIMILARITY = 0.5;
const MAX_CONTENT_TOKENS = 80;

interface Tree {
  // Children by nearest captured ancestor, in page order; the key null holds the elements with no captured ancestor.
  children: Map<PageElement | null, PageElement[]>;
  parent: Map<PageElement, PageElement | null>;
  byId: Map<string, PageElement>;
}

// Decides which baseline element is the same thing as which current element.
//
// An element's XPath is its position, not its identity: inserting or removing one element renumbers every sibling
// after it, so two different elements often share a path across builds. Elements are therefore matched by what they
// are, in this order: their HTML id; then, parent by parent from the top, the children of two matched parents are
// lined up in page order by their content, the way a text diff lines up lines, so one insertion or removal shifts
// nothing; what an edit left unequal is matched by resemblance, then by position among same-tag siblings. The path
// is used only for elements whose parents could not be matched at all.
export function pairElements(baseline: readonly PageElement[], current: readonly PageElement[]): ElementPair[] {
  const b = tree(baseline);
  const c = tree(current);
  const counterpart = new Map<PageElement, PageElement>();
  const taken = new Set<PageElement>();
  const signature = signatures(b, c);
  const content = contents(b, c);
  const todo: [PageElement | null, PageElement | null][] = [];
  const pair = (old: PageElement, now: PageElement) => {
    counterpart.set(old, now);
    taken.add(now);
    todo.push([old, now]);
  };
  const free = (side: 'b' | 'c') => (e: PageElement) => (side === 'b' ? !counterpart.has(e) : !taken.has(e));

  for (const [old, now] of uniqueMatches(baseline, current, (e) => (e.attrId ? `${e.tag}#${e.attrId}` : null))) pair(old, now);
  todo.unshift([null, null]);

  const drain = () => {
    while (todo.length > 0) {
      const [old, now] = todo.shift()!;
      alignChildren(b.children.get(old) ?? [], c.children.get(now) ?? [], { counterpart, taken, signature, content, pair });
    }
  };
  drain();

  // What is left sits under parents that were never matched: a block moved elsewhere, or a page rebuilt around it.
  for (let changed = true; changed; ) {
    changed = false;
    const restB = baseline.filter(free('b'));
    const restC = current.filter(free('c'));
    for (const [old, now] of uniqueMatches(restB, restC, (e) => (e.text ? `${e.tag}|${e.text}` : null))) {
      pair(old, now);
      changed = true;
    }
    // A container whose matched children all sit in one container on the other side is that container.
    for (const old of baseline.filter(free('b'))) {
      const parents = new Set((b.children.get(old) ?? []).map((child) => counterpart.get(child)).filter((x): x is PageElement => x !== undefined).map((x) => c.parent.get(x) ?? null));
      const [only] = parents;
      if (parents.size === 1 && only && !taken.has(only) && only.tag === old.tag) {
        pair(old, only);
        changed = true;
      }
    }
    drain();
  }

  const orphan = (t: Tree, isFree: (e: PageElement) => boolean) => (e: PageElement) => isFree(e) && ancestors(t, e).every(isFree);
  const orphansC = new Map(current.filter(orphan(c, free('c'))).map((e) => [e.elementId, e]));
  for (const old of baseline.filter(orphan(b, free('b')))) {
    const now = orphansC.get(old.elementId);
    if (now && now.tag === old.tag && !taken.has(now)) pair(old, now);
  }
  drain();

  return [
    ...baseline.filter((e) => counterpart.has(e)).map((e) => ({ baseline: e, current: counterpart.get(e)! })),
    ...baseline.filter(free('b')).map((e) => ({ baseline: e, current: null })),
    ...current.filter(free('c')).map((e) => ({ baseline: null, current: e })),
  ];
}

interface Alignment {
  counterpart: Map<PageElement, PageElement>;
  taken: Set<PageElement>;
  signature: Map<PageElement, string>;
  content: Map<PageElement, Set<string>>;
  pair: (old: PageElement, now: PageElement) => void;
}

function alignChildren(olds: readonly PageElement[], nows: readonly PageElement[], state: Alignment): void {
  const { counterpart, taken, signature, pair } = state;
  const same = (old: PageElement, now: PageElement) => {
    const known = counterpart.get(old);
    if (known) return known === now;
    return !taken.has(now) && signature.get(old) === signature.get(now);
  };
  let b = 0;
  let c = 0;
  for (const [nextB, nextC] of [...longestCommon(olds, nows, same), [olds.length, nows.length] as const]) {
    pairGap(olds.slice(b, nextB).filter((e) => !counterpart.has(e)), nows.slice(c, nextC).filter((e) => !taken.has(e)), state);
    if (nextB < olds.length && nextC < nows.length && !counterpart.has(olds[nextB]!)) pair(olds[nextB]!, nows[nextC]!);
    b = nextB + 1;
    c = nextC + 1;
  }
}

// Between two lined-up siblings: an old and a new element are the same one edited when they resemble each other; then
// same-tag elements are taken in order when there are as many old as new, which is an element replaced in place.
function pairGap(olds: PageElement[], nows: PageElement[], state: Alignment): void {
  let next = 0;
  for (const old of olds) {
    const match = nows.findIndex((candidate, index) => index >= next && !state.taken.has(candidate) && resembles(old, candidate, state.content));
    if (match === -1) continue;
    state.pair(old, nows[match]!);
    next = match + 1;
  }
  const restOld = olds.filter((e) => !state.counterpart.has(e));
  const restNow = nows.filter((e) => !state.taken.has(e));
  for (const tag of new Set(restOld.map((e) => e.tag))) {
    const a = restOld.filter((e) => e.tag === tag);
    const z = restNow.filter((e) => e.tag === tag);
    if (a.length === z.length) a.forEach((old, i) => state.pair(old, z[i]!));
  }
}

function resembles(old: PageElement, now: PageElement, content: Map<PageElement, Set<string>>): boolean {
  if (old.tag !== now.tag) return false;
  if (old.attrId && now.attrId && old.attrId !== now.attrId) return false;
  if (old.text && now.text && isSamePattern(old.text, now.text)) return true;
  const a = content.get(old)!;
  const z = content.get(now)!;
  if (a.size === 0 || z.size === 0) return false;
  let shared = 0;
  for (const token of a) if (z.has(token)) shared += 1;
  return shared / Math.max(a.size, z.size) >= MIN_SIMILARITY;
}

function tree(elements: readonly PageElement[]): Tree {
  const byId = new Map(elements.map((e) => [e.elementId, e]));
  const children = new Map<PageElement | null, PageElement[]>();
  const parent = new Map<PageElement, PageElement | null>();
  for (const element of elements) {
    let owner: PageElement | null = null;
    for (let id = parentOf(element.elementId); id.length > 0 && !owner; id = parentOf(id)) owner = byId.get(id) ?? null;
    if (owner === element) owner = null;
    parent.set(element, owner);
    children.set(owner, [...(children.get(owner) ?? []), element]);
  }
  return { children, parent, byId };
}

function ancestors(t: Tree, element: PageElement): PageElement[] {
  const chain: PageElement[] = [];
  for (let up = t.parent.get(element) ?? null; up; up = t.parent.get(up) ?? null) chain.push(up);
  return chain;
}

// What an element is, apart from where it is: its tag, id, text and everything inside it.
function signatures(...trees: Tree[]): Map<PageElement, string> {
  const known = new Map<PageElement, string>();
  const of = (t: Tree, element: PageElement): string => {
    const cached = known.get(element);
    if (cached !== undefined) return cached;
    const inside = (t.children.get(element) ?? []).map((child) => of(t, child)).join(',');
    const value = hash(`${element.tag}|${element.attrId ?? ''}|${element.text}|${inside}`);
    known.set(element, value);
    return value;
  };
  for (const t of trees) for (const element of t.parent.keys()) of(t, element);
  return known;
}

// The words an element and its descendants show, with digits levelled so "$350" and "$870" count as the same word.
function contents(...trees: Tree[]): Map<PageElement, Set<string>> {
  const known = new Map<PageElement, Set<string>>();
  const of = (t: Tree, element: PageElement): Set<string> => {
    const cached = known.get(element);
    if (cached) return cached;
    const tokens = new Set(words(element.text));
    for (const child of t.children.get(element) ?? []) {
      if (tokens.size >= MAX_CONTENT_TOKENS) break;
      tokens.add(`<${child.tag}>`);
      for (const token of of(t, child)) tokens.add(token);
    }
    known.set(element, tokens);
    return tokens;
  };
  for (const t of trees) for (const element of t.parent.keys()) of(t, element);
  return known;
}

function words(text: string): string[] {
  return text.toLowerCase().replace(/\d/g, '0').split(/[^a-z0-9$%]+/).filter(Boolean);
}

function hash(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x1b873593;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) ^ (h2 >>> 13);
  }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}${value.length.toString(36)}`;
}

function uniqueMatches(baseline: readonly PageElement[], current: readonly PageElement[], key: (e: PageElement) => string | null): [PageElement, PageElement][] {
  const once = (elements: readonly PageElement[]) => {
    const seen = new Map<string, PageElement | null>();
    for (const element of elements) {
      const k = key(element);
      if (k) seen.set(k, seen.has(k) ? null : element);
    }
    return seen;
  };
  const olds = once(baseline);
  const nows = once(current);
  const matches: [PageElement, PageElement][] = [];
  for (const [k, old] of olds) {
    const now = nows.get(k);
    if (old && now) matches.push([old, now]);
  }
  return matches;
}

// Longest common subsequence: index pairs of the siblings that are the same on both sides, in page order.
function longestCommon(olds: readonly PageElement[], nows: readonly PageElement[], same: (old: PageElement, now: PageElement) => boolean): (readonly [number, number])[] {
  const n = olds.length;
  const m = nows.length;
  if (n === 0 || m === 0 || n * m > MAX_ALIGNMENT_CELLS) return [];
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lengths[i * width + j] = same(olds[i]!, nows[j]!) ? lengths[(i + 1) * width + j + 1]! + 1 : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const pairs: (readonly [number, number])[] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (same(olds[i]!, nows[j]!)) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

function parentOf(elementId: string): string {
  return elementId.slice(0, elementId.lastIndexOf('/'));
}
