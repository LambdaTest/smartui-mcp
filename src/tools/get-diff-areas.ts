import { z } from 'zod/v4';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { buildId, projectId, screenshotId } from './inputs.js';
import { presentArea, presentScreenshot, variantLabel } from './present.js';

export const getDiffAreas = defineTool({
  name: 'smartui_get_diff_areas',
  title: 'Get the changed areas of a screenshot',
  description:
    'Get where a screenshot differs from its baseline, as numbered areas (area_id, x, y, width, height in the current ' +
    'screenshot). Nearby diff boxes are merged into one area. diff_source says where they come from: smart_ignore ' +
    '(SmartUI\'s stored boxes), strict (changed pixels, computed here for builds compared strictly) or layout (the ' +
    'elements SmartUI\'s layout comparison could not match, for screenshots taken in layout mode). An empty list ' +
    'means no differences were found. Read-only.',
  input: z.object({ project_id: projectId, build_id: buildId, screenshot_id: screenshotId }).strict(),
  hints: READ_ONLY,
  async run(input, { evidence }) {
    const screenshot = await evidence.findScreenshot({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id });
    const { boxes, areas, source } = await evidence.areas(screenshot);
    const label = `${screenshot.name} (${variantLabel(screenshot)})`;
    return {
      summary: boxes
        ? `${label}: ${areas.length} changed area(s) from ${boxes.current.length} diff box(es).`
        : `${label}: no diff boxes are stored for this screenshot.`,
      data: {
        screenshot: presentScreenshot(screenshot),
        diff_source: source,
        diff_boxes_found: boxes !== null,
        areas: areas.map(presentArea),
        baseline_box_count: boxes?.baseline.length ?? 0,
      },
    };
  },
});
