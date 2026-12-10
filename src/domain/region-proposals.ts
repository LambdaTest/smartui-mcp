import type { ElementChange } from './dom-diff.js';
import type { PageElement } from './elements.js';
import { areaOf } from './geometry.js';
import type { RegionType } from './regions.js';
import type { Area, Box } from './types.js';

export type RegionMethod = 'anchored_region' | 'code_change' | 'pixel_region';
export type SelectorKind = 'id' | 'class' | 'cssSelector' | 'xpath';

export interface Selector {
  kind: SelectorKind;
  value: string;
}

export interface RegionProposal {
  areaId: string;
  method: RegionMethod;
  rect: Box;
  element: { elementId: string; tag: string; text: string } | null;
  // Unique selectors for the element, best first; empty for a pixel region.
  selectors: Selector[];
  // Only for code_change: the snapshot options to add, and the same in a JavaScript snapshot call.
  options: Record<string, Record<string, string[]>> | null;
  snippet: string | null;
}

export interface SkippedProposal {
  areaId: string;
  elementId: string | null;
  reason: string;
}

export interface ProposalContext {
  screenshotName: string;
  regionType: RegionType;
  // SmartUI anchors regions to elements only on omni projects, and only where the page structure was captured.
  canAnchor: boolean;
  image: { width: number; height: number };
  // A PDF page: its elements are text runs with no selectors, so a region is anchored to the text or drawn as pixels.
  isDocument?: boolean;
}

// A region over half the screenshot hides more than it protects (a real change inside it goes unseen), and one under
// 16 square pixels is noise.
export const MAX_REGION_FRACTION = 0.5;
// The dashboard draws no region narrower or shorter than 10 pixels (MIN_RECT_SIZE).
export const MIN_REGION_SIDE_PX = 10;

export function proposeRegions(
  areas: readonly { area: Area; changes: readonly ElementChange[] | null }[],
  elements: readonly PageElement[] | null,
  context: ProposalContext,
): { proposals: RegionProposal[]; skipped: SkippedProposal[] } {
  const proposals: RegionProposal[] = [];
  const skipped: SkippedProposal[] = [];
  const byId = new Map((elements ?? []).map((e) => [e.elementId, e]));
  const seen = new Set<string>();
  for (const { area, changes } of areas) {
    // An element that moved or changed size on its own is a layout change to look at, not content to hide.
    const broken = new Set((changes ?? []).filter(isLayoutBreak).map((c) => c.elementId));
    for (const elementId of broken) {
      if (seen.has(elementId)) continue;
      seen.add(elementId);
      skipped.push({ areaId: area.id, elementId, reason: `moved or changed size by more than ${LAYOUT_BREAK_PX}px on its own: a layout change, not content to ignore` });
    }
    const targets = (changes ?? [])
      .filter((c) => !c.knockOn && c.kind !== 'missing' && !broken.has(c.elementId))
      .map((c) => byId.get(c.elementId))
      .filter((e): e is PageElement => e !== undefined && !seen.has(e.elementId));
    if (elements && targets.length === 0 && broken.size > 0) continue;
    if (!elements || targets.length === 0) {
      addIfSized(proposals, skipped, context, { areaId: area.id, method: 'pixel_region', rect: area.rect, element: null, selectors: [], options: null, snippet: null });
      continue;
    }
    for (const element of targets) {
      seen.add(element.elementId);
      const selectors = context.isDocument ? [] : selectorsFor(element, elements);
      const method: RegionMethod = context.canAnchor ? 'anchored_region' : context.isDocument ? 'pixel_region' : 'code_change';
      const best = selectors[0];
      const options = method === 'code_change' && best ? { [optionsKey(context.regionType)]: { [best.kind]: [best.value] } } : null;
      addIfSized(proposals, skipped, context, {
        areaId: area.id,
        method,
        rect: roundBox(element.box),
        element: { elementId: element.elementId, tag: element.tag, text: element.text },
        selectors,
        options,
        snippet: options ? snapshotSnippet(context.screenshotName, options) : null,
      });
    }
  }
  return { proposals, skipped };
}

const LAYOUT_BREAK_PX = 3;

function isLayoutBreak(change: ElementChange): boolean {
  if (change.knockOn || (change.kind !== 'moved' && change.kind !== 'resized')) return false;
  return [change.dx, change.dy, change.dw, change.dh].some((d) => Math.abs(d ?? 0) > LAYOUT_BREAK_PX);
}

// The SDK turns an id into "#id" and a class into ".class" as they are, so a name that is not a plain CSS
// identifier (React's ":r1:", Tailwind's "md:flex", "2xl") would make a selector that matches nothing or throws.
const PLAIN_NAME = /^-?[A-Za-z_][A-Za-z0-9_-]*$/;

// id and class work only when they pick out this one element among the captured ones; otherwise the XPath does.
// Elements with no size are not captured, so "one" here is not a promise about the live page.
export function selectorsFor(element: PageElement, all: readonly PageElement[]): Selector[] {
  const selectors: Selector[] = [];
  if (element.attrId && PLAIN_NAME.test(element.attrId) && all.filter((e) => e.attrId === element.attrId).length === 1) selectors.push({ kind: 'id', value: element.attrId });
  for (const name of element.classes) {
    if (PLAIN_NAME.test(name) && all.filter((e) => e.classes.includes(name)).length === 1) {
      selectors.push({ kind: 'class', value: name });
      break;
    }
  }
  if (element.classes.length > 0) {
    const css = `${element.tag}.${element.classes.map(cssEscape).join('.')}`;
    const matches = all.filter((e) => e.tag === element.tag && element.classes.every((c) => e.classes.includes(c)));
    if (matches.length === 1) selectors.push({ kind: 'cssSelector', value: css });
  }
  selectors.push({ kind: 'xpath', value: element.elementId });
  return selectors;
}

// The snapshot option of the SmartUI SDKs and CLI that does the same as each region type.
function optionsKey(type: RegionType): 'ignoreDOM' | 'selectDOM' | 'ignoreColors' {
  return type === 'select' ? 'selectDOM' : type === 'ignoreColors' ? 'ignoreColors' : 'ignoreDOM';
}

function snapshotSnippet(name: string, options: Record<string, Record<string, string[]>>): string {
  return `await smartuiSnapshot(page, ${JSON.stringify(name)}, ${JSON.stringify(options, null, 2)});`;
}

function addIfSized(proposals: RegionProposal[], skipped: SkippedProposal[], context: ProposalContext, proposal: RegionProposal): void {
  // Clamp to the image so a proposal never extends past it, which smartui_edit_region refuses.
  const rect = clampToImage(proposal.rect, context.image);
  const size = areaOf(rect);
  const reason =
    size > MAX_REGION_FRACTION * context.image.width * context.image.height
      ? 'covers more than half of the screenshot'
      : rect.width < MIN_REGION_SIDE_PX || rect.height < MIN_REGION_SIDE_PX
        ? `narrower or shorter than ${MIN_REGION_SIDE_PX} pixels`
        : null;
  if (reason) skipped.push({ areaId: proposal.areaId, elementId: proposal.element?.elementId ?? null, reason });
  else proposals.push({ ...proposal, rect });
}

function clampToImage(box: Box, image: { width: number; height: number }): Box {
  const x = Math.max(0, Math.min(box.x, image.width));
  const y = Math.max(0, Math.min(box.y, image.height));
  return { x, y, width: Math.max(0, Math.min(box.x + box.width, image.width) - x), height: Math.max(0, Math.min(box.y + box.height, image.height) - y) };
}

function roundBox(box: Box): Box {
  const x = Math.max(0, Math.floor(box.x));
  const y = Math.max(0, Math.floor(box.y));
  return { x, y, width: Math.ceil(box.x + box.width) - x, height: Math.ceil(box.y + box.height) - y };
}

function cssEscape(name: string): string {
  const escaped = name.replace(/([^A-Za-z0-9_-])/g, '\\$1');
  // A CSS identifier may not start with a digit (or a hyphen then a digit), so that leading digit is escaped as a code point.
  if (/^\d/.test(escaped)) return `\\3${escaped[0]} ${escaped.slice(1)}`;
  if (/^-\d/.test(escaped)) return `-\\3${escaped[1]} ${escaped.slice(2)}`;
  return escaped;
}
