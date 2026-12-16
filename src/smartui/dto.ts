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
  baselineStrategy: str,
  total: num,
  // Moved to now when a build of the project starts and when the project is renamed or its settings change.
  updateTimestamp: str,
  recentBuildStatus: z.object({ status: str }).nullish(),
});

// actualProjects counts every project that matches; data holds one page of them.
export const projectListDto = z.object({ data: z.array(projectDto).nullish(), total: num, actualProjects: num });

export const buildDto = z.object({
  buildId: z.string(),
  projectId: str,
  name: str,
  buildNumber: num,
  status: str,
  // The build's verdict as the dashboard and the project list show it: approved, pending-approval, error, ...
  overallStatus: str,
  branch: str,
  baseline: bool,
  baselineBuildId: str,
  partialBuild: bool,
  commitId: str,
  createTimestamp: str,
  projectCategory: str,
  comparisonStrategy: str,
  discoveryErrors: num,
  renderingErrors: num,
});

// Per screenshot name, then browser, then viewport: the resources that failed to load.
export const buildErrorsDto = z.object({
  screenshots: z
    .array(
      z.object({
        name: str,
        url: str,
        browsers: z.record(z.string(), z.record(z.string(), z.array(z.object({ statusCode: str, url: str, resourceType: str })).nullish()).nullish()).nullish(),
      }),
    )
    .nullish(),
});

// GET /build/{id}/errors?source=all&view=grouped: every error and warning recorded for the run, grouped by type, reason, status code and message.
export const buildIssuesDto = z.object({
  data: z
    .object({
      total: num,
      errorCount: num,
      warningCount: num,
      issues: z
        .array(
          z.object({
            stage: str,
            severity: str,
            reason: str,
            statusCode: str,
            message: str,
            trace: str,
            firstSeenAt: str,
            screenshotCount: num,
            occurrences: num,
            screenshots: z.array(z.object({ screenshotName: str, screenshotId: str })).nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});

export const buildListDto = z.object({ data: z.array(buildDto).nullish(), total: num, filteredTotalBuilds: num, project: z.object({ gdprCompliance: bool }).nullish() });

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
  captured_image_timestamp: str,
  compared_image_timestamp: str,
  captured_diff_timestamp: str,
  baseline_diff_timestamp: str,
});

export const buildScreenshotsDto = z.object({
  screenshots: z.array(screenshotDto).nullish(),
  build: z.object({ build_id: str, name: str, build_type: str }).nullish(),
  project: z.object({ projectCategory: str }).nullish(),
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

const mappingSide = z.object({ screenshotId: str, testType: str, rectangles: z.array(rawRegion).nullish(), baselineRectangles: z.array(rawRegion).nullish() }).nullish();

export const testinfoDto = z.object({
  // How many screenshot names the build has, whatever page was asked for; at the top level, not inside data.
  total: num,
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

// What the summary of a build is doing, read without starting or spending anything.
export const aiSummaryStatusDto = z.object({
  currentStatus: str,
  reason: str,
  isSummaryPresent: bool,
  screenshotCount: num,
  totalChanges: num,
  totalBugs: num,
  pendingScreenshots: num,
  classificationCount: z.record(z.string(), z.number()).nullish(),
});

const summaryBox = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

// One shape for a finished summary and for "still being made" (status and message only).
export const aiSummaryDto = z.object({
  status: str,
  message: str,
  summary: str,
  riskScore: num,
  riskBand: str,
  classifiedScreenshots: num,
  likelyBugScreenshots: num,
  totalScreenshots: num,
  groupedScreenshots: num,
  hiddenChanges: num,
  totalCreditsUsed: num,
  categories: z
    .record(
      z.string(),
      z.object({
        count: num,
        items: z
          .array(
            z.object({
              groupId: str,
              title: str,
              description: str,
              changeType: str,
              elementType: str,
              screenshotCount: num,
              likelyBug: bool,
              bugSignals: z.array(z.string()).nullish(),
              likelyBugs: z.array(z.object({ changeId: str, title: str, bugSignals: z.array(z.string()).nullish() })).nullish(),
              action: str,
              actionId: str,
              ignoredChanges: z.array(z.object({ changeId: str, actionId: str })).nullish(),
              screenshots: z
                .array(z.object({ screenshotId: str, screenshotName: str, browser: str, resolution: str, deviceName: str, boxes: z.array(summaryBox).nullish() }))
                .nullish(),
            }),
          )
          .nullish(),
      }),
    )
    .nullish(),
});

export const aiHiddenChangesDto = z.object({
  items: z
    .array(
      z.object({
        ruleId: str,
        scope: str,
        title: str,
        changes: z.array(z.object({ changeId: str, screenshotId: str, screenshotName: str, title: str, box: summaryBox.nullish() })).nullish(),
      }),
    )
    .nullish(),
});

export const aiIgnoreRuleDto = z.object({
  ruleId: str,
  scope: str,
  title: str,
  category: str,
  changeType: str,
  elementType: str,
  screenshotNames: z.array(z.string()).nullish(),
  browser: str,
  resolution: str,
  buildId: str,
  createdByName: str,
  createTimestamp: str,
  status: str,
  actionId: str,
});

export const aiIgnoreRulesDto = z.object({ rules: z.array(aiIgnoreRuleDto).nullish() });

export const aiGroupActionDto = z.object({ actionId: str, action: str, screenshots: z.array(z.string()).nullish(), ruleId: str, status: str });

export const aiUndoDto = z.object({ status: str, reverted: z.array(z.string()).nullish(), skipped: z.array(z.string()).nullish() });

export const aiRuleDeletedDto = z.object({ unhidden: num });

// The AI result of one screenshot as the summary numbers it: the change id is the screenshot id and the change's place in this list.
export const aiScreenshotChangesDto = z.object({
  status: str,
  paintedBoxes: z.object({ currentBoxes: z.array(paintedBox).nullish() }).nullish(),
  elements: z
    .array(z.object({ boxId: str, changeId: str, title: str, description: str, category: str, element_type: str, likelyBug: bool, hide: bool, hiddenByRule: str, action: str, actionId: str }))
    .nullish(),
});

export const savedRegionsDto = z
  .object({ anchorSummary: z.object({ applied: z.number(), total: z.number(), message: str }).nullish() })
  .nullish();

// One shape for a finished comparison and for one still running; only a finished one carries screenshotStatus.
export const comparisonDto = z.object({ message: str, screenshotStatus: str, misMatchPercentage: z.union([z.string(), z.number()]).nullish() });

export const createdProjectDto = z.object({
  data: z.object({ projectId: z.string(), name: str, projectCategory: str, platform: str, baselineStrategy: str }).passthrough(),
});

export type RawRegionDto = z.infer<typeof rawRegion>;
