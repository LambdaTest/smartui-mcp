import { z } from 'zod/v4';

// Upstream fields are loosely typed and often null; every field is optional so one odd row cannot fail a whole list.
const str = z.string().nullish();
const num = z.number().nullish();
const bool = z.boolean().nullish();

export const projectDto = z.object({
  projectId: z.string(),
  name: str,
  platform: str,
  projectType: str,
  projectCategory: str,
  total: num,
  recentBuildStatus: z.object({ status: str }).nullish(),
});

export const projectListDto = z.object({ data: z.array(projectDto).nullish(), total: num });

export const buildDto = z.object({
  buildId: z.string(),
  projectId: str,
  name: str,
  buildNumber: num,
  status: str,
  branch: str,
  baseline: bool,
  baselineBuildId: str,
  partialBuild: bool,
  commitId: str,
  createTimestamp: str,
  projectCategory: str,
  comparisonStrategy: str,
});

export const buildListDto = z.object({ data: z.array(buildDto).nullish(), total: num });

export const screenshotDto = z.object({
  captured_image_id: z.string(),
  compared_image_id: str,
  screenshot_name: str,
  browser_name: str,
  viewport: str,
  os: str,
  mismatch_percentage: num,
  status: str,
  captured_image: str,
  baseline_image: str,
  compared_image: str,
  captured_diff: str,
  baseline_diff: str,
});

export const buildScreenshotsDto = z.object({
  screenshots: z.array(screenshotDto).nullish(),
  build: z.object({ build_id: str, name: str, build_type: str }).nullish(),
});

const boxDto = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

export const diffBoxesDto = z.object({
  baselineDiffs: z.array(boxDto).nullish(),
  capturedDiffs: z.array(boxDto).nullish(),
});

export type ProjectDto = z.infer<typeof projectDto>;
export type BuildDto = z.infer<typeof buildDto>;
export type ScreenshotDto = z.infer<typeof screenshotDto>;

const rawRegion = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  type: str,
  id: str,
}).passthrough();

const mappingSide = z.object({ screenshotId: str, rectangles: z.array(rawRegion).nullish(), baselineRectangles: z.array(rawRegion).nullish() }).nullish();

export const testinfoDto = z.object({
  data: z
    .object({
      Screenshots: z
        .array(
          z.object({
            screenshotname: str,
            documentId: str,
            ignoreType: str,
            Images: z
              .array(
                z.object({
                  browserName: str,
                  screenshotMapping: z
                    .array(z.object({ resolution: str, deviceName: str, pageno: z.union([z.string(), z.number()]).nullish(), tobeComparedScreenshotData: mappingSide, baselineScreenshotData: mappingSide }))
                    .nullish(),
                }),
              )
              .nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});

const paintedBox = z.object({ boxId: str, x: z.number(), y: z.number(), width: z.number(), height: z.number() });

export const aiDiffDto = z.object({
  misMatchPercentage: str,
  message: str,
  paintedBoxes: z.object({ baselineBoxes: z.array(paintedBox).nullish(), currentBoxes: z.array(paintedBox).nullish() }).nullish(),
  elements: z
    .array(z.object({ boxId: str, element_type: str, title: str, description: str, category: str, likelyBug: bool, hide: bool }))
    .nullish(),
});

export const savedRegionsDto = z
  .object({ anchorSummary: z.object({ applied: z.number(), total: z.number(), message: str }).nullish() })
  .nullish();

// One shape for a finished comparison and for one still running; only a finished one carries screenshotStatus.
export const comparisonDto = z.object({ message: str, screenshotStatus: str, misMatchPercentage: z.union([z.string(), z.number()]).nullish() });

export const createdProjectDto = z.object({
  data: z.object({ projectId: z.string(), name: str, projectCategory: str, platform: str }).passthrough(),
});

export type RawRegionDto = z.infer<typeof rawRegion>;
