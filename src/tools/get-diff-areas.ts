import { z } from 'zod/v4';
import { toAreas } from '../domain/areas.js';
import { buildLocation, diffBoxesKey } from '../domain/artefact-path.js';
import { NotFoundError } from '../errors.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { buildId, projectId, screenshotId } from './inputs.js';
import { presentArea, presentScreenshot, variantLabel } from './present.js';

export const getDiffAreas = defineTool({
  name: 'smartui_get_diff_areas',
  title: 'Get the changed areas of a screenshot',
  description:
    'Get where a screenshot differs from its baseline, as numbered areas (area_id, x, y, width, height in the current ' +
    'screenshot). Nearby diff boxes are merged into one area. An empty list means no differences were recorded. Read-only.',
  input: z.object({ project_id: projectId, build_id: buildId, screenshot_id: screenshotId }).strict(),
  hints: READ_ONLY,
  async run(input, { api }) {
    const { screenshots } = await api.getBuildScreenshots(input.project_id, input.build_id);
    const screenshot = screenshots.find((s) => s.id === input.screenshot_id);
    if (!screenshot) {
      throw new NotFoundError(
        `Screenshot ${input.screenshot_id} is not in build ${input.build_id}.`,
        'Use smartui_list_screenshots to find the ss_id.',
      );
    }
    const location = screenshot.artefacts.current ? buildLocation(screenshot.artefacts.current) : null;
    const boxes = location ? await api.getDiffBoxes(diffBoxesKey(location, screenshot.id)) : null;
    const areas = toAreas(boxes?.current ?? []);
    const label = `${screenshot.name} (${variantLabel(screenshot)})`;
    return {
      summary: boxes
        ? `${label}: ${areas.length} changed area(s) from ${boxes.current.length} diff box(es).`
        : `${label}: no diff boxes are stored for this screenshot.`,
      data: {
        screenshot: presentScreenshot(screenshot),
        diff_boxes_found: boxes !== null,
        areas: areas.map(presentArea),
        baseline_box_count: boxes?.baseline.length ?? 0,
      },
    };
  },
});
