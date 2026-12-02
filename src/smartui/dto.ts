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
  build: z.object({ build_id: str, name: str }).nullish(),
});

const boxDto = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

export const diffBoxesDto = z.object({
  baselineDiffs: z.array(boxDto).nullish(),
  capturedDiffs: z.array(boxDto).nullish(),
});

export type ProjectDto = z.infer<typeof projectDto>;
export type BuildDto = z.infer<typeof buildDto>;
export type ScreenshotDto = z.infer<typeof screenshotDto>;
