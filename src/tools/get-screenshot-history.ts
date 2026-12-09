import { z } from 'zod/v4';
import type { Build } from '../domain/types.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { HISTORY, type ElementHistory, type HistoryPattern, type ScreenshotHistory } from '../services/history-service.js';
import { buildId, projectId, screenshotId } from './inputs.js';
import { presentScreenshot, variantLabel } from './present.js';

const READING: Record<HistoryPattern, string> = {
  stable: 'the same in every build looked at',
  changes_every_build: 'different in every build, so it looks like content that varies from run to run',
  new_in_this_build: 'the same in the earlier builds and different only in this one, so it looks like a change made in this build',
  changes_sometimes: 'different in some builds and the same in others',
  not_enough_history: 'not enough earlier builds to tell a habit from a one-off',
};

const presentBuild = (build: Build) => ({ build_id: build.id, build_number: build.number, name: build.name, created_at: build.createdAt });

function presentElement(element: ElementHistory) {
  return {
    element_id: element.elementId,
    tag: element.tag,
    pattern: element.pattern,
    reading: `${element.differentIn} of ${element.compared} build-to-build comparison(s) differ: ${READING[element.pattern]}.`,
    values: element.values.map((value) => ({ build_number: value.build.number, state: value.state, ...(value.text !== null ? { text: value.text } : {}) })),
  };
}

function summary(result: ScreenshotHistory): string {
  const earlier = result.builds.slice(1);
  const withIt = earlier.filter((entry) => entry.screenshot);
  const head = `${result.screenshot.name} (${variantLabel(result.screenshot)}): ${earlier.length} earlier build(s) looked at, ${withIt.length} with this screenshot.`;
  if (earlier.length === 0) return `${head} This is the oldest build on its branch, so there is nothing to compare with.`;
  if (!result.pageDataAvailable) return `${head} No page data was captured for it, so only status and mismatch per build are given.`;
  if (result.elements.length === 0) return `${head} No element was checked; pass element_ids from smartui_get_dom_changes or smartui_get_dom to follow specific ones.`;
  const counts = new Map<HistoryPattern, number>();
  for (const element of result.elements) counts.set(element.pattern, (counts.get(element.pattern) ?? 0) + 1);
  const parts = [...counts].map(([pattern, count]) => `${count} ${pattern.replaceAll('_', ' ')}`);
  const missing = result.unknownElementIds.length ? ` ${result.unknownElementIds.length} element id(s) are not on this screenshot; smartui_get_dom lists its elements with their ids.` : '';
  return `${head} ${result.elements.length} element(s) followed: ${parts.join(', ')}.${missing}`;
}

export const getScreenshotHistory = defineTool({
  name: 'smartui_get_screenshot_history',
  title: 'Get the history of a screenshot across earlier builds',
  description:
    'How one screenshot, and elements on it, looked in the builds before this one: status and mismatch per build, and ' +
    'for each element its text in every build with a count of how often it differed. Use it before calling a change ' +
    'dynamic (content that varies on every run) or before proposing an ignore region: one build cannot tell a value ' +
    'that always changes from one that changed once. Leave element_ids out to follow the elements whose content ' +
    `changed in this build (the first ${HISTORY.MAX_ELEMENTS} are listed; a review checks a dynamic verdict against all of them). Looks at ${HISTORY.DEFAULT_BUILDS} earlier builds on the same branch by default, ${HISTORY.MAX_BUILDS} at most. Read-only.`,
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      screenshot_id: screenshotId,
      element_ids: z
        .array(z.string().trim().min(1).max(2000))
        .min(1)
        .max(HISTORY.MAX_ELEMENTS)
        .optional()
        .describe('Elements to follow, from smartui_get_dom_changes or smartui_get_dom; left out, the elements whose content changed in this build'),
      builds: z.number().int().min(1).max(HISTORY.MAX_BUILDS).optional().describe(`Earlier builds to look at; ${HISTORY.DEFAULT_BUILDS} when left out`),
    })
    .strict(),
  hints: READ_ONLY,
  async run(input, { history, review }) {
    const result = await history.history(
      { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id },
      { builds: input.builds, elementIds: input.element_ids },
    );
    // An open review of this build checks a dynamic verdict against the read that follows everything that changed.
    if (input.element_ids === undefined) {
      await review.recordHistory(input.project_id, input.build_id, input.screenshot_id, {
        complete: result.changedElementsLeftOut === 0,
        pageData: result.pageDataAvailable,
        elements: Object.fromEntries(result.elements.map((element) => [element.elementId, { kind: element.change ?? '', differentIn: element.differentIn, compared: element.compared, box: element.box }])),
      });
    }
    const shown = result.elements.slice(0, HISTORY.MAX_ELEMENTS);
    const notShown = result.elements.length - shown.length + result.changedElementsLeftOut;
    return {
      summary: summary(result),
      data: {
        screenshot: presentScreenshot(result.screenshot),
        // Newest first; the first entry is the build asked about.
        builds: result.builds.map((entry, index) => ({
          ...presentBuild(entry.build),
          this_build: index === 0,
          in_build: entry.screenshot !== null,
          ...(entry.screenshot ? { screenshot_id: entry.screenshot.id, status: entry.screenshot.status, mismatch_percentage: entry.screenshot.mismatchPercentage } : {}),
        })),
        elements_from: result.elementsFrom,
        elements: shown.map(presentElement),
        ...(result.unknownElementIds.length ? { element_ids_not_found: result.unknownElementIds } : {}),
        ...(notShown > 0 ? { more_changed_elements: notShown } : {}),
      },
    };
  },
});
