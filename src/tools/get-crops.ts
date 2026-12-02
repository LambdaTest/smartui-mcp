import { z } from 'zod/v4';
import { InvalidInputError, NotFoundError } from '../errors.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { buildId, projectId, screenshotId } from './inputs.js';
import { presentCrop, presentScreenshot } from './present.js';

const coordinate = (what: string) => z.number().int().min(0).max(100_000).optional().describe(what);

export const getCrops = defineTool({
  name: 'smartui_get_crops',
  title: 'Get image crops of a screenshot',
  description:
    'Cut the same region out of the baseline, current and diff images of a screenshot at full resolution. Give an ' +
    'area_id from smartui_get_diff_areas, or x, y, width and height in current-screenshot pixels for any other region. ' +
    'Crops are returned as images and saved as files. Read-only.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      screenshot_id: screenshotId,
      area_id: z.string().regex(/^a\d{1,4}$/).optional().describe('Area id such as a3, from smartui_get_diff_areas'),
      x: coordinate('Left edge in pixels, with y, width and height instead of area_id'),
      y: coordinate('Top edge in pixels'),
      width: coordinate('Width in pixels'),
      height: coordinate('Height in pixels'),
    })
    .strict(),
  hints: READ_ONLY,
  async run(input, { evidence }) {
    const ref = { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id };
    const rect = [input.x, input.y, input.width, input.height];
    const hasRect = rect.every((v) => v !== undefined);
    if (hasRect === Boolean(input.area_id) || (!hasRect && rect.some((v) => v !== undefined))) {
      throw new InvalidInputError('Give either area_id, or all of x, y, width and height.');
    }
    let region = { x: input.x ?? 0, y: input.y ?? 0, width: input.width ?? 0, height: input.height ?? 0 };
    let name = `r${region.x}-${region.y}-${region.width}x${region.height}`;
    if (input.area_id) {
      const screenshot = await evidence.findScreenshot(ref);
      const area = (await evidence.areas(screenshot)).areas.find((a) => a.id === input.area_id);
      if (!area) throw new NotFoundError(`Area ${input.area_id} does not exist for this screenshot.`, 'Use smartui_get_diff_areas to list area ids.');
      region = area.rect;
      name = area.id;
    }
    const { screenshot, crops, images } = await evidence.crops(ref, region, name);
    return {
      summary: `${screenshot.name}: ${crops.length} crop(s) of ${name}.`,
      data: { screenshot: presentScreenshot(screenshot), crops: crops.map(presentCrop) },
      images,
    };
  },
});
