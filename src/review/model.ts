import { z } from 'zod/v4';

export const VERDICTS = ['bug', 'expected', 'dynamic'] as const;
export type Verdict = (typeof VERDICTS)[number];

export const GROUP_KINDS = ['page_change', 'pixel_change', 'new_screenshot', 'no_diff_data'] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

const box = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

export const memberSchema = z.object({
  screenshotId: z.string(),
  screenshotName: z.string(),
  variant: z.string(),
  areaIds: z.array(z.string()),
  rects: z.array(box),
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
});

export const reviewFileSchema = z.object({
  version: z.literal(1),
  projectId: z.string(),
  buildId: z.string(),
  buildName: z.string(),
  scope: z.object({ screenshotName: z.string().nullable(), variant: z.string().nullable() }),
  createdAt: z.string(),
  updatedAt: z.string(),
  // Screenshot id -> area ids whose evidence the agent has received.
  evidence: z.record(z.string(), z.array(z.string())),
  groups: z.array(groupSchema),
  truncatedGroups: z.number(),
  // Screenshots with a change in a group the limit cut: they have changes nobody judged.
  truncatedScreenshotIds: z.array(z.string()).default([]),
  // Open screenshots past the number one review plans; they were not looked at.
  unplannedScreenshots: z.number().default(0),
});

export type ReviewMember = z.infer<typeof memberSchema>;
export type Finding = z.infer<typeof findingSchema>;
export type ReviewGroup = z.infer<typeof groupSchema>;
export type ReviewFile = z.infer<typeof reviewFileSchema>;
