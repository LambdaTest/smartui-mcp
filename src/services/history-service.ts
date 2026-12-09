import type { ChangeKind, ElementPair } from '../domain/dom-diff.js';
import { pairElements } from '../domain/dom-diff.js';
import type { PageElement } from '../domain/elements.js';
import type { Box, Build, Screenshot } from '../domain/types.js';
import { NotFoundError } from '../errors.js';
import { pairTextElements } from '../pdf/pair-text.js';
import type { SmartUIApi } from '../smartui/smartui-api.js';
import type { EvidenceService, ScreenshotRef } from './evidence-service.js';

export const HISTORY = {
  DEFAULT_BUILDS: 3,
  MAX_BUILDS: 5,
  MAX_ELEMENTS: 10,
  // How many changed elements a read without ids follows. Following one costs no request, so the limit is only on what a review keeps.
  MAX_FOLLOWED: 200,
  BUILD_PAGE: 25,
  // How far down the build list the given build is looked for.
  MAX_BUILDS_SCANNED: 200,
} as const;

// Kinds of change that say an element's own content differs, as opposed to it having been pushed or restyled.
const OWN_CONTENT_KINDS = new Set(['text', 'new', 'missing', 'state']);

export type ValueState = 'present' | 'absent' | 'no_page_data' | 'not_in_build';

export interface ElementValue {
  build: Build;
  state: ValueState;
  text: string | null;
}

// stable: same in every build looked at. changes_every_build: differs between every pair of builds in a row.
// new_in_this_build: same in the earlier builds, different only in this one. changes_sometimes: anything between.
export type HistoryPattern = 'stable' | 'changes_every_build' | 'new_in_this_build' | 'changes_sometimes' | 'not_enough_history';

export interface ElementHistory {
  elementId: string;
  tag: string;
  // Where the element is on the screenshot of the build asked about (on its baseline, for one removed in this build).
  box: Box;
  // The kind of change that made a read without ids follow it; null for an element asked for by id.
  change: ChangeKind | null;
  // Newest first; the first entry is the build asked about.
  values: ElementValue[];
  differentIn: number;
  compared: number;
  pattern: HistoryPattern;
}

export interface BuildEntry {
  build: Build;
  // The same screenshot name, browser and viewport in that build; null when the build does not have it.
  screenshot: Screenshot | null;
}

export interface ScreenshotHistory {
  screenshot: Screenshot;
  // Newest first; the first entry is the build asked about.
  builds: BuildEntry[];
  elements: ElementHistory[];
  elementsFrom: 'given' | 'changed_in_this_build' | 'none';
  unknownElementIds: string[];
  pageDataAvailable: boolean;
  // Changed elements a read without ids did not follow, because it follows a limited number.
  changedElementsLeftOut: number;
}

export interface HistoryServiceDeps {
  api: SmartUIApi;
  evidence: EvidenceService;
}

interface Target {
  element: PageElement;
  change: ChangeKind | null;
  // The side of this build's comparison the element was found on; an element removed in this build exists only in its baseline.
  side: 'current' | 'baseline';
}

export class HistoryService {
  constructor(private readonly deps: HistoryServiceDeps) {}

  async history(ref: ScreenshotRef, options: { builds?: number | undefined; elementIds?: readonly string[] | undefined } = {}): Promise<ScreenshotHistory> {
    const screenshot = await this.deps.evidence.findScreenshot(ref);
    const [thisBuild, ...earlier] = await this.buildsUpTo(ref.projectId, ref.buildId, options.builds ?? HISTORY.DEFAULT_BUILDS);
    const builds: BuildEntry[] = [{ build: thisBuild!, screenshot }];
    // One build at a time: each list call makes SmartUI read every screenshot row of that build.
    for (const build of earlier) builds.push({ build, screenshot: await this.sameScreenshot(ref.projectId, build, screenshot) });

    const [current, baseline] = await Promise.all([this.deps.evidence.elementsOf(screenshot, 'current'), this.deps.evidence.elementsOf(screenshot, 'baseline')]);
    const { targets, from, unknown, leftOut } = await this.targets(screenshot, current, baseline, options.elementIds);
    const elements = targets.length > 0 ? await this.elementHistories(screenshot, targets, { current, baseline }, builds) : [];
    return { screenshot, builds, elements, elementsFrom: targets.length > 0 ? from : 'none', unknownElementIds: unknown, pageDataAvailable: current !== null, changedElementsLeftOut: leftOut };
  }

  // The given build followed by the builds created before it on the same branch, newest first.
  private async buildsUpTo(projectId: string, buildId: string, earlierWanted: number): Promise<Build[]> {
    const found: Build[] = [];
    for (let offset = 0; offset < HISTORY.MAX_BUILDS_SCANNED; offset += HISTORY.BUILD_PAGE) {
      const page = await this.deps.api.listBuilds(projectId, HISTORY.BUILD_PAGE, offset);
      for (const build of page) {
        if (found.length === 0 ? build.id === buildId : sameBranch(build, found[0]!)) found.push(build);
        if (found.length === earlierWanted + 1) return found;
      }
      if (page.length < HISTORY.BUILD_PAGE) break;
    }
    if (found.length === 0) {
      throw new NotFoundError(`Build ${buildId} is not among the newest ${HISTORY.MAX_BUILDS_SCANNED} builds of the project.`, 'History is read for recent builds only.');
    }
    return found;
  }

  private async sameScreenshot(projectId: string, build: Build, like: Screenshot): Promise<Screenshot | null> {
    // A PDF page is listed under its document, so the list is not narrowed by name for it.
    const { screenshots } = await this.deps.api.getBuildScreenshots(projectId, build.id, like.document ? undefined : like.name).catch((error: unknown) => {
      if (error instanceof NotFoundError) return { screenshots: [] as Screenshot[] };
      throw error;
    });
    return screenshots.find((s) => s.name === like.name && s.browser === like.browser && s.viewport === like.viewport && s.document?.page === like.document?.page) ?? null;
  }

  private async targets(
    screenshot: Screenshot,
    current: PageElement[] | null,
    baseline: PageElement[] | null,
    elementIds: readonly string[] | undefined,
  ): Promise<{ targets: Target[]; from: 'given' | 'changed_in_this_build'; unknown: string[]; leftOut: number }> {
    // A removed element is looked up on the baseline side: on the current side its xpath now points at the sibling that took its place.
    const find = (id: string, prefer: 'current' | 'baseline' = 'current'): Target | null => {
      for (const side of prefer === 'baseline' ? (['baseline', 'current'] as const) : (['current', 'baseline'] as const)) {
        const element = (side === 'current' ? current : baseline)?.find((e) => e.elementId === id);
        if (element) return { element, side, change: null };
      }
      return null;
    };
    if (elementIds?.length) {
      const ids = [...new Set(elementIds)];
      const targets = ids.map((id) => find(id));
      return { targets: targets.filter((t): t is Target => t !== null), from: 'given', unknown: ids.filter((_, i) => targets[i] === null), leftOut: 0 };
    }
    if (!current || !baseline) return { targets: [], from: 'changed_in_this_build', unknown: [], leftOut: 0 };
    // Without ids, the question is about what changed in this build: is each of those a one-off or a habit?
    const { areas } = await this.deps.evidence.areas(screenshot);
    // Every change is followed, not the first few of each area: a review checks its verdicts against this read.
    const dom = await this.deps.evidence.domChanges(screenshot, areas, { maxChanges: Number.MAX_SAFE_INTEGER });
    const wanted = new Map<string, ChangeKind>();
    for (const area of dom.byArea.values()) {
      for (const change of area?.changes ?? []) {
        if (OWN_CONTENT_KINDS.has(change.kind) && !change.knockOn && !wanted.has(change.elementId)) wanted.set(change.elementId, change.kind);
      }
    }
    const found = [...wanted].flatMap(([id, kind]) => {
      const target = find(id, kind === 'missing' ? 'baseline' : 'current');
      return target ? [{ ...target, change: kind }] : [];
    });
    return { targets: found.slice(0, HISTORY.MAX_FOLLOWED), from: 'changed_in_this_build', unknown: [], leftOut: Math.max(0, found.length - HISTORY.MAX_FOLLOWED) };
  }

  private async elementHistories(
    screenshot: Screenshot,
    targets: readonly Target[],
    reference: { current: PageElement[] | null; baseline: PageElement[] | null },
    builds: readonly BuildEntry[],
  ): Promise<ElementHistory[]> {
    const pair = screenshot.document ? pairTextElements : pairElements;
    const values = new Map<Target, ElementValue[]>(targets.map((target) => [target, []]));
    for (const [index, entry] of builds.entries()) {
      if (index === 0) {
        for (const target of targets) values.get(target)!.push(valueOf(entry.build, target.side === 'current' ? target.element : null));
        continue;
      }
      const earlier = entry.screenshot ? await this.deps.evidence.elementsOf(entry.screenshot, 'current') : null;
      const pairsBySide = new Map<'current' | 'baseline', ElementPair[]>();
      for (const target of targets) {
        if (!entry.screenshot || !earlier) {
          values.get(target)!.push({ build: entry.build, state: entry.screenshot ? 'no_page_data' : 'not_in_build', text: null });
          continue;
        }
        // The earlier build's elements are matched to this build's, so an element is found again even when the page around it shifted.
        let pairs = pairsBySide.get(target.side);
        if (!pairs) pairsBySide.set(target.side, (pairs = pair(earlier, reference[target.side] ?? [])));
        values.get(target)!.push(valueOf(entry.build, pairs.find((p) => p.current === target.element)?.baseline ?? null));
      }
    }
    return targets.map((target) => ({ ...summarise(target.element, values.get(target)!), change: target.change }));
  }
}

function sameBranch(build: Build, like: Build): boolean {
  return !like.branch || build.branch === like.branch;
}

function valueOf(build: Build, element: PageElement | null): ElementValue {
  return element ? { build, state: 'present', text: element.text } : { build, state: 'absent', text: null };
}

const signature = (value: ElementValue) => (value.state === 'present' ? `present|${value.text ?? ''}` : 'absent');

export function summarise(element: Pick<PageElement, 'elementId' | 'tag' | 'box'>, values: ElementValue[]): ElementHistory {
  const known = values.filter((v) => v.state === 'present' || v.state === 'absent');
  const differs = known.slice(1).map((value, i) => signature(value) !== signature(known[i]!));
  const differentIn = differs.filter(Boolean).length;
  const compared = differs.length;
  const pattern: HistoryPattern =
    compared < 2
      ? 'not_enough_history'
      : differentIn === 0
        ? 'stable'
        : differentIn === compared
          ? 'changes_every_build'
          : differentIn === 1 && differs[0] === true && values[0] === known[0]
            ? 'new_in_this_build'
            : 'changes_sometimes';
  return { elementId: element.elementId, tag: element.tag, box: element.box, change: null, values, differentIn, compared, pattern };
}
