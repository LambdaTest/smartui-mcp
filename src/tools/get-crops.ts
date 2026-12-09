import { z } from 'zod/v4';
import type { Area } from '../domain/types.js';
import { InvalidInputError, NotFoundError } from '../errors.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { buildId, projectId, screenshotId } from './inputs.js';
import { presentCrop, presentScreenshot } from './present.js';

function rectangleArea(input: { x?: number; y?: number; width?: number; height?: number }): Area {
  const rect = { x: input.x ?? 0, y: input.y ?? 0, width: input.width ?? 0, height: input.height ?? 0 };
  return { id: `r${rect.x}-${rect.y}-${rect.width}x${rect.height}`, rect, boxes: [rect], side: 'current' };
}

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
    const screenshot = await evidence.findScreenshot(ref);
    const area = input.area_id ? (await evidence.areas(screenshot)).areas.find((a) => a.id === input.area_id) : rectangleArea(input);
    if (!area) throw new NotFoundError(`Area ${input.area_id} does not exist for this screenshot.`, 'Use smartui_get_diff_areas to list area ids.');
    const { crops, images } = await evidence.crops(screenshot, area);
    // A rectangle that misses the image gives no crop; say how large the image is so the call can be corrected.
    if (crops.length === 0 && !input.area_id) {
      const size = await evidence.imageSize(screenshot);
      if (size) {
        throw new InvalidInputError(
          `The rectangle at x ${area.rect.x}, y ${area.rect.y} (${area.rect.width} x ${area.rect.height}) is outside the screenshot, which is ${size.width} x ${size.height} pixels.`,
          `Give a rectangle inside 0 to ${size.width} across and 0 to ${size.height} down.`,
        );
      }
      throw new NotFoundError('The images of this screenshot could not be read, so there is nothing to cut from.', 'Check the screenshot with smartui_list_screenshots; a screenshot still being processed has no images yet.');
    }
    return {
      summary: `${screenshot.name}: ${crops.length} crop(s) of ${area.id}.`,
      data: { screenshot: presentScreenshot(screenshot), crops: crops.map(presentCrop) },
      images,
    };
  },
});
