import { z } from 'zod/v4';

export const VERDICTS = ['bug', 'expected', 'dynamic'] as const;
export type Verdict = (typeof VERDICTS)[number];

// ai_change: a group taken from the build's stored AI summary rather than worked out from the page data.
export const GROUP_KINDS = ['page_change', 'pixel_change', 'new_screenshot', 'no_diff_data', 'ai_change'] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

const box = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

// One changed element's history: the kind of its change, in how many of the build-to-build comparisons looked at its
// text or presence differed, and where it is on the screenshot.
const elementHistorySchema = z.object({ kind: z.string(), differentIn: z.number(), compared: z.number(), box });

// What a history read without element ids found for one screenshot: every element whose content changed in this build.
export const historyReadSchema = z.object({
  // False when more elements changed than one read follows.
  complete: z.boolean(),
  // False when the screenshot has no page structure (an app screenshot, an uploaded image): nothing could be followed.
  pageData: z.boolean().default(true),
  elements: z.record(z.string(), elementHistorySchema),
});

export const memberSchema = z.object({
  screenshotId: z.string(),
  screenshotName: z.string(),
  variant: z.string(),
  areaIds: z.array(z.string()),
  rects: z.array(box),
  // True for a page of an uploaded PDF; absent in a review planned before this was recorded.
  document: z.boolean().optional(),
});

export const findingSchema = z.object({
  verdict: z.enum(VERDICTS),
  description: z.string(),
  reason: z.string().nullable(),
  region: box.nullable(),
  submittedAt: z.string(),
});

export const groupSchema = z.object({
  id: z.string(),
  kind: z.enum(GROUP_KINDS),
  summary: z.string(),
  labels: z.array(z.string()),
  largestMovePx: z.number(),
  // The furthest an element in this group was pushed by another change.
  largestPushPx: z.number().default(0),
  // "<screenshot name>|<element id>" of the elements this group's own changes are on, and of the changes that pushed it.
  elements: z.array(z.string()).default([]),
  causes: z.array(z.string()).default([]),
  members: z.array(memberSchema),
  finding: findingSchema.nullable(),
  // What the AI summary said of this group; its groupId is what an action on the group takes.
  ai: z
    .object({
      groupId: z.string(),
      category: z.string(),
      changeType: z.string(),
      elementType: z.string(),
      likelyBug: z.boolean(),
      bugSignals: z.array(z.string()),
      action: z.string(),
      actionId: z.string(),
    })
    .nullable()
    .default(null),
});

export const reviewFileSchema = z.object({
  version: z.literal(1),
  projectId: z.string(),
  buildId: z.string(),
  buildName: z.string(),
  // The kind of build (omni, pdf, ...); a review planned before the project's category was recorded has only this.
  buildType: z.string().nullable().default(null),
  // The project's category (web, app, omni, pdf), which decides the form of a screenshot's dashboard address.
  projectCategory: z.string().nullable().default(null),
  scope: z.object({ screenshotName: z.string().nullable(), variant: z.string().nullable() }),
  createdAt: z.string(),
  updatedAt: z.string(),
  // Screenshot id -> area ids whose evidence the agent has received.
  evidence: z.record(z.string(), z.array(z.string())),
  // Screenshot id -> what smartui_get_screenshot_history reported for it during this review.
  history: z.record(z.string(), historyReadSchema).default({}),
  // Screenshot id -> its revision when the review was planned, for every screenshot that was open then. Null in a review planned before this was recorded.
  planned: z.record(z.string(), z.string()).nullable().default(null),
  groups: z.array(groupSchema),
  truncatedGroups: z.number(),
  // Screenshots with a change in a group the limit cut: they have changes nobody judged.
  truncatedScreenshotIds: z.array(z.string()).default([]),
  // Open screenshots past the number one review plans; they were not looked at.
  unplannedScreenshots: z.number().default(0),
  // ai_summary when the groups came from the build's stored AI summary; page_changes when the review grouped the
  // changes itself, which it does for every build without one.
  groupedBy: z.enum(['ai_summary', 'page_changes']).default('page_changes'),
  aiSummary: z
    .object({
      status: z.string(),
      text: z.string(),
      riskScore: z.number().nullable(),
      riskBand: z.string().nullable(),
      screenshotsAnalysed: z.number().nullable(),
      screenshotsWithLikelyBugs: z.number().nullable(),
    })
    .nullable()
    .default(null),
});

export type ReviewMember = z.infer<typeof memberSchema>;
export type Finding = z.infer<typeof findingSchema>;
export type ReviewGroup = z.infer<typeof groupSchema>;
export type ReviewFile = z.infer<typeof reviewFileSchema>;
export type HistoryRead = z.infer<typeof historyReadSchema>;
export type ElementHistoryRead = z.infer<typeof elementHistorySchema>;
