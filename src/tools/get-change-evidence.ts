import { z } from 'zod/v4';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { areaIds, buildId, projectId, screenshotId } from './inputs.js';
import { failedToLoad, presentAreaDom, presentCrop, presentHint, presentNetworkErrors, presentScreenshot, variantLabel } from './present.js';

export const getChangeEvidence = defineTool({
  name: 'smartui_get_change_evidence',
  title: 'Get the evidence for changes in a screenshot',
  description:
    'Get what is needed to judge each changed area of a screenshot: the page changes inside it and, for areas the page ' +
    'changes do not explain, baseline, current and diff image crops at full resolution. Crops are returned as images and ' +
    'saved as files. Results are paged by size; remaining_area_ids lists the areas for the next call. Read-only.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      screenshot_id: screenshotId,
      area_ids: areaIds,
      crops_for_explained: z.boolean().default(false).describe('Also return crops for areas the page changes already explain'),
    })
    .strict(),
  hints: READ_ONLY,
  async run(input, { evidence, review }) {
    const page = await evidence.evidence({
      projectId: input.project_id,
      buildId: input.build_id,
      screenshotId: input.screenshot_id,
      cropsForExplained: input.crops_for_explained,
      ...(input.area_ids ? { areaIds: input.area_ids } : {}),
    });
    // An open review of this build counts these areas as seen, which its evidence check requires.
    await review.recordEvidence(input.project_id, input.build_id, input.screenshot_id, page.areas.map((a) => a.area.id));
    const failed = await evidence.networkErrors({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, page.screenshot);
    const cropped = page.areas.filter((a) => a.crops).length;
    const more = page.remainingAreaIds.length > 0 ? ` ${page.remainingAreaIds.length} more area(s) in the next call.` : '';
    return {
      summary: `${page.screenshot.name} (${variantLabel(page.screenshot)}): evidence for ${page.areas.length} area(s), ${cropped} with crops.${more}${failedToLoad(failed)}`,
      data: {
        screenshot: presentScreenshot(page.screenshot),
        dom_available: page.domAvailable,
        areas: page.areas.map((a) => ({
          area_id: a.area.id,
          rect: a.area.rect,
          explained_by_dom: a.explained,
          dom: presentAreaDom(a.dom),
          crops: a.crops ? a.crops.map(presentCrop) : null,
        })),
        remaining_area_ids: page.remainingAreaIds,
        ...presentNetworkErrors(failed),
        hints: (await evidence.hints(page.screenshot, page.source, page.allAreas, page.areas.flatMap((a) => a.dom?.changes.map((c) => c.label) ?? []))).map(presentHint),
      },
      images: page.images,
    };
  },
});
