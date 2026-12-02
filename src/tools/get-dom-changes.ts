import { z } from 'zod/v4';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { areaIds, buildId, projectId, screenshotId } from './inputs.js';
import { presentAreaDom, presentScreenshot, variantLabel } from './present.js';

export const getDomChanges = defineTool({
  name: 'smartui_get_dom_changes',
  title: 'Get the page changes behind a screenshot diff',
  description:
    'Compare the page structure captured with the baseline and current screenshot inside each changed area: elements ' +
    'missing, new, with changed text, moved (dx, dy in pixels), resized or restyled. Each change has a label: ' +
    'bug_candidate (moved or resized more than 3px), knock_on (pushed by an inserted, removed or resized element named ' +
    'in caused_by), dynamic_candidate (same text pattern, different numbers or dates), ' +
    'minor_drift, or needs_verdict. Text only, no images. Read-only.',
  input: z.object({ project_id: projectId, build_id: buildId, screenshot_id: screenshotId, area_ids: areaIds }).strict(),
  hints: READ_ONLY,
  async run(input, { evidence }) {
    const screenshot = await evidence.findScreenshot({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id });
    const { areas } = await evidence.areas(screenshot);
    const selected = input.area_ids ? areas.filter((a) => input.area_ids?.includes(a.id)) : areas;
    const dom = await evidence.domChanges(screenshot, selected);
    const missing = (['baseline', 'current'] as const).filter((side) => !dom.available[side]);
    const explained = selected.filter((a) => (dom.byArea.get(a.id)?.changes.length ?? 0) > 0).length;
    return {
      summary:
        missing.length > 0
          ? `${screenshot.name} (${variantLabel(screenshot)}): no page structure was captured for the ${missing.join(' and ')} screenshot; use smartui_get_change_evidence for image crops.`
          : `${screenshot.name} (${variantLabel(screenshot)}): page changes explain ${explained} of ${selected.length} area(s).`,
      data: {
        screenshot: presentScreenshot(screenshot),
        dom_available: dom.available,
        areas: selected.map((area) => ({ area_id: area.id, rect: area.rect, dom: presentAreaDom(dom.byArea.get(area.id) ?? null) })),
      },
    };
  },
});
