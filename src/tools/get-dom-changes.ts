import { z } from 'zod/v4';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { isExplained } from '../services/evidence-service.js';
import { areaIds, buildId, projectId, screenshotId } from './inputs.js';
import { failedToLoad, labelsOf, presentAreaDom, presentCrop, presentHint, presentNetworkErrors, presentScreenshot, variantLabel } from './present.js';

export const getDomChanges = defineTool({
  name: 'smartui_get_dom_changes',
  title: 'Get the page changes behind a screenshot diff',
  description:
    'Compare the page structure captured with the baseline and current screenshot inside each changed area: elements ' +
    'missing, new, with changed text, moved (dx, dy in pixels), resized or restyled. Each change has a label: ' +
    'bug_candidate (moved or resized more than 3px), knock_on (pushed by an inserted, removed or resized element named ' +
    'in caused_by), dynamic_candidate (same text pattern, different numbers or dates; a guess from this one build, which smartui_get_screenshot_history confirms), minor_drift, or needs_verdict. ' +
    'Screenshots captured without page structure (uploaded images, Figma) get baseline, current and diff crops of each ' +
    'area instead, paged like smartui_get_change_evidence. Resources that failed to load on the page (a stylesheet, ' +
    'image or font that returned an error) are listed as network_errors, since they often explain the change. Read-only.',
  input: z.object({ project_id: projectId, build_id: buildId, screenshot_id: screenshotId, area_ids: areaIds }).strict(),
  hints: READ_ONLY,
  async run(input, { evidence, review }) {
    const ref = { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id };
    const screenshot = await evidence.findScreenshot(ref);
    const { areas, source } = await evidence.areas(screenshot);
    const selected = input.area_ids ? areas.filter((a) => input.area_ids?.includes(a.id)) : areas;
    const dom = await evidence.domChanges(screenshot, selected);
    const label = `${screenshot.name} (${variantLabel(screenshot)})`;
    const failed = await evidence.networkErrors(ref, screenshot);
    const missing = (['baseline', 'current'] as const).filter((side) => !dom.available[side]);

    if (missing.length > 0) {
      const page = await evidence.evidence({ ...ref, ...(input.area_ids ? { areaIds: input.area_ids } : {}) });
      await review.recordEvidence(input.project_id, input.build_id, input.screenshot_id, page.areas.map((a) => a.area.id));
      const more = page.remainingAreaIds.length > 0 ? ` ${page.remainingAreaIds.length} more area(s) in the next call.` : '';
      return {
        summary: `${label}: no page structure was captured for the ${missing.join(' and ')} screenshot; crops of ${page.areas.length} area(s) instead.${more}${failedToLoad(failed)}`,
        data: {
          screenshot: presentScreenshot(screenshot),
          dom_available: dom.available,
          areas: page.areas.map((a) => ({ area_id: a.area.id, rect: a.area.rect, dom: null, crops: a.crops ? a.crops.map(presentCrop) : null })),
          remaining_area_ids: page.remainingAreaIds,
          ...presentNetworkErrors(failed),
          hints: (await evidence.hints(screenshot, source, areas, [])).map(presentHint),
        },
        images: page.images,
      };
    }

    const explainedIds = selected.filter((a) => isExplained(dom.byArea.get(a.id))).map((a) => a.id);
    // Areas the page changes explain count as seen for the review; the rest still need crops through the evidence tool.
    await review.recordEvidence(input.project_id, input.build_id, input.screenshot_id, explainedIds);
    return {
      summary: `${label}: page changes explain ${explainedIds.length} of ${selected.length} area(s).${failedToLoad(failed)}`,
      data: {
        screenshot: presentScreenshot(screenshot),
        dom_available: dom.available,
        areas: selected.map((area) => ({ area_id: area.id, rect: area.rect, dom: presentAreaDom(dom.byArea.get(area.id) ?? null) })),
        ...presentNetworkErrors(failed),
        hints: (await evidence.hints(screenshot, source, areas, labelsOf(dom.byArea))).map(presentHint),
      },
    };
  },
});
