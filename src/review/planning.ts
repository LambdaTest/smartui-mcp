import type { ChangeLabel } from '../domain/classify.js';
import type { ChangeKind } from '../domain/dom-diff.js';
import type { Area, Screenshot } from '../domain/types.js';
import type { GroupKind, ReviewGroup, ReviewMember } from './model.js';

export interface PlannedChange {
  kind: ChangeKind;
  elementId: string;
  before?: string | undefined;
  after?: string | undefined;
  dx?: number | undefined;
  dy?: number | undefined;
  dw?: number | undefined;
  dh?: number | undefined;
  styles?: readonly { property: string; before: string; after: string }[] | undefined;
  label: ChangeLabel;
  causedBy?: readonly { kind: string; elementId: string; text?: string | undefined }[] | undefined;
}

export interface ScreenshotPlanInput {
  screenshot: Screenshot;
  variant: string;
  areas: { area: Area; changes: PlannedChange[] | null }[];
}

const PIXEL_GRID = 16;
const LABEL_ORDER: ChangeLabel[] = ['bug_candidate', 'needs_verdict', 'dynamic_candidate', 'minor_drift', 'knock_on'];

// One group per distinct change: the same page change on every browser, viewport or page is reviewed once, and an
// area holding several changes (a strict comparison often boxes a whole page) gets a verdict for each of them.
// Moves another change accounts for are judged together, once per cause.
export function planGroups(inputs: readonly ScreenshotPlanInput[], maxGroups: number): { groups: ReviewGroup[]; truncated: number; truncatedScreenshotIds: string[] } {
  const byKey = new Map<string, Draft>();
  for (const input of inputs) {
    if (input.screenshot.status === 'new') {
      addMember(byKey, `new|${input.screenshot.id}`, 'new_screenshot', `New screenshot "${input.screenshot.name}" has no baseline`, input, []);
      continue;
    }
    if (input.areas.length === 0) {
      addMember(byKey, `nodata|${input.screenshot.id}`, 'no_diff_data', `"${input.screenshot.name}" is marked changed but no diff areas are stored`, input, []);
      continue;
    }
    for (const { area, changes } of input.areas) {
      if (changes && changes.length > 0) {
        for (const change of changes.filter((c) => c.label !== 'knock_on')) {
          addMember(byKey, `page|${changeKey(change, input.screenshot.name)}`, 'page_change', describeChanges([change]), input, [area], [change]);
        }
        const knockOns = new Map<string, PlannedChange[]>();
        for (const change of changes.filter((c) => c.label === 'knock_on')) {
          const cause = change.causedBy?.[0];
          const key = `${input.screenshot.name}|${cause ? `${cause.kind}|${cause.elementId}` : change.elementId}`;
          knockOns.set(key, [...(knockOns.get(key) ?? []), change]);
        }
        for (const [key, pushed] of knockOns) {
          addMember(byKey, `pushed|${key}`, 'page_change', describePushed(pushed), input, [area], pushed);
        }
      } else {
        addMember(byKey, `pixel|${input.screenshot.name}|${pixelSignature(area)}`, 'pixel_change', `Pixel change in "${input.screenshot.name}" with no page change behind it`, input, [area]);
      }
    }
  }
  const ordered = [...byKey.values()].sort((a, b) => rank(a) - rank(b));
  const kept = ordered.slice(0, maxGroups).map((draft, index) => toGroup(draft, index));
  const cut = ordered.slice(maxGroups);
  return { groups: kept, truncated: cut.length, truncatedScreenshotIds: [...new Set(cut.flatMap((draft) => [...draft.members.keys()]))] };
}

interface Draft {
  kind: GroupKind;
  summary: string;
  labels: Set<ChangeLabel>;
  largestMovePx: number;
  largestPushPx: number;
  elements: Set<string>;
  kinds: Set<string>;
  causes: Set<string>;
  members: Map<string, ReviewMember>;
}

function addMember(
  byKey: Map<string, Draft>,
  key: string,
  kind: GroupKind,
  summary: string,
  input: ScreenshotPlanInput,
  areas: Area[],
  changes: readonly PlannedChange[] = [],
): void {
  const draft: Draft = byKey.get(key) ?? {
    kind,
    summary,
    labels: new Set<ChangeLabel>(),
    largestMovePx: 0,
    largestPushPx: 0,
    elements: new Set<string>(),
    kinds: new Set<string>(),
    causes: new Set<string>(),
    members: new Map<string, ReviewMember>(),
  };
  const name = input.screenshot.name;
  for (const change of changes) {
    draft.labels.add(change.label);
    const moved = Math.max(Math.abs(change.dx ?? 0), Math.abs(change.dy ?? 0));
    // A move another change accounts for is judged through that change, not as a layout break of its own; how far
    // it was pushed is kept apart, so it cannot pass for content that merely varies.
    if (change.label === 'knock_on') {
      draft.largestPushPx = Math.max(draft.largestPushPx, moved, Math.abs(change.dw ?? 0), Math.abs(change.dh ?? 0));
      for (const cause of change.causedBy ?? []) draft.causes.add(`${name}|${cause.elementId}`);
    } else {
      draft.largestMovePx = Math.max(draft.largestMovePx, moved);
      draft.elements.add(`${name}|${change.elementId}`);
      draft.kinds.add(change.kind);
    }
  }
  const member = draft.members.get(input.screenshot.id) ?? {
    screenshotId: input.screenshot.id,
    screenshotName: input.screenshot.name,
    variant: input.variant,
    areaIds: [],
    rects: [],
  };
  for (const area of areas) {
    if (!member.areaIds.includes(area.id)) {
      member.areaIds.push(area.id);
      member.rects.push(area.rect);
    }
  }
  draft.members.set(input.screenshot.id, member);
  byKey.set(key, draft);
}

function toGroup(draft: Draft, index: number): ReviewGroup {
  return {
    id: `g${index + 1}`,
    kind: draft.kind,
    summary: draft.summary,
    labels: LABEL_ORDER.filter((l) => draft.labels.has(l)),
    largestMovePx: draft.largestMovePx,
    largestPushPx: draft.largestPushPx,
    elements: [...draft.elements],
    kinds: [...draft.kinds],
    causes: [...draft.causes],
    members: [...draft.members.values()],
    finding: null,
    ai: null,
  };
}

function rank(draft: Draft): number {
  if (draft.kind === 'new_screenshot' || draft.kind === 'no_diff_data') return 90;
  if (draft.kind === 'pixel_change') return 50;
  const best = LABEL_ORDER.findIndex((label) => draft.labels.has(label));
  return best === -1 ? 40 : best * 10;
}

const MOVE_BUCKET_PX = 8;
const SAME_PLACE_PX = 3;

// What makes two changes the same change, reviewed once.
// An edit with text is known by its text: the same wording change on every browser, viewport and page is one group.
// A change with no text of its own (a move, a resize, a restyle, an untitled block added or removed) says nothing
// that could tie it to another page, so it is the same change only on the same screenshot name, on the same
// element, by about the same amount; a path such as div[3] names different things on different pages.
function changeKey(change: PlannedChange, screenshotName: string): string {
  const document = change.elementId.startsWith(PDF_ELEMENT_PREFIX);
  const worded = change.kind === 'text' || ((change.kind === 'new' || change.kind === 'missing') && Boolean(change.before || change.after));
  if (worded) return document ? documentSignature(change) : [change.kind, change.elementId, change.before ?? '', change.after ?? ''].join('|');
  const amount = [change.dx, change.dy, change.dw, change.dh].map(bucket).join(',');
  const styles = (change.styles ?? []).map((s) => `${s.property}:${s.before}>${s.after}`).sort().join(';');
  // Every line of a PDF page that shifted by the same amount is one block that moved.
  return [change.kind, document ? 'pdf' : change.elementId, screenshotName, amount, styles].join('|');
}

function bucket(delta: number | undefined): string {
  const size = Math.abs(delta ?? 0);
  if (size <= SAME_PLACE_PX) return '0';
  return `${(delta ?? 0) < 0 ? '-' : '+'}${Math.round(size / MOVE_BUCKET_PX)}`;
}

const PDF_ELEMENT_PREFIX = '/pdf/';

// A PDF line has no identity beyond its text, and the same edit often repeats on every page (a footer date), where the
// rest of the line differs only by the page number. So an edit is known by the words it removed and added.
function documentSignature(change: PlannedChange): string {
  const before = (change.before ?? '').split(/\s+/).filter(Boolean);
  const after = (change.after ?? '').split(/\s+/).filter(Boolean);
  const removed = before.filter((word) => !after.includes(word));
  const added = after.filter((word) => !before.includes(word));
  return [change.kind, 'pdf', removed.join(' '), added.join(' ')].join('|');
}

function describePushed(changes: readonly PlannedChange[]): string {
  const cause = changes[0]?.causedBy?.[0];
  const by = cause ? `${cause.kind} ${cause.text ? `"${cause.text.slice(0, 60)}"` : cause.elementId}` : 'another change';
  return `${changes.length} element(s) moved or resized only because of the ${by}`;
}

function pixelSignature(area: Area): string {
  const { x, y, width, height } = area.rect;
  return [x, y, width, height].map((v) => Math.round(v / PIXEL_GRID)).join(',');
}

function describeChanges(changes: readonly PlannedChange[]): string {
  const parts = changes.slice(0, 3).map((c) => {
    switch (c.kind) {
      case 'text':
        return `"${c.before}" became "${c.after}"`;
      case 'moved':
        return `${c.elementId} moved ${c.dx ?? 0},${c.dy ?? 0}px`;
      case 'missing':
        return `${c.before ? `"${c.before}"` : c.elementId} is missing`;
      case 'new':
        return `new ${c.after ? `"${c.after}"` : c.elementId}`;
      default:
        return `${c.elementId} ${c.kind}`;
    }
  });
  const more = changes.length > 3 ? `, and ${changes.length - 3} more` : '';
  return `${parts.join('; ')}${more}`;
}
