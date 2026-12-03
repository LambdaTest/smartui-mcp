import { z } from 'zod/v4';
import { InvalidInputError } from '../errors.js';
import { defineTool, type ToolContext } from '../mcp/tool.js';
import { VERDICTS, type ReviewFile, type ReviewGroup } from '../review/model.js';
import { requireFound } from '../smartui/smartui-api.js';
import { buildId, projectId } from './inputs.js';

// Starting a review writes a local review file, so these tools are not read-only; nothing in SmartUI changes.
const WRITES_LOCAL_FILE = { readOnly: false, destructive: false, idempotent: true, openWorld: false };

const groupId = z.string().regex(/^g\d{1,4}$/).describe('Group id such as g2, from smartui_get_review_next');

export const getReviewNext = defineTool({
  name: 'smartui_get_review_next',
  title: 'Start or continue a SmartUI build review',
  description:
    'Start or continue a guided review of a build. Changes are grouped so the same change on every browser, viewport ' +
    'or page is judged once, and ordered worst first. Returns the next unjudged group and the screenshot areas whose ' +
    'evidence is needed before a finding is accepted. Progress is kept in a local file, so a review can be resumed. ' +
    'Nothing in SmartUI is changed.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId.optional().describe('Build id; leave out to review the latest build'),
      screenshot_name: z.string().trim().min(1).max(300).optional().describe('Review only this screenshot name'),
      variant: z.string().trim().min(1).max(100).optional().describe('Review only variants matching this, e.g. "chrome 1280"'),
      restart: z.boolean().default(false).describe('Discard the saved review of this build and plan it again'),
    })
    .strict(),
  hints: WRITES_LOCAL_FILE,
  pageContent: true,
  async run(input, context) {
    const buildIdToReview = input.build_id ?? (await latestBuildId(context, input.project_id));
    const progress = await context.review.next(
      { projectId: input.project_id, buildId: buildIdToReview, screenshotName: input.screenshot_name, variant: input.variant },
      input.restart,
    );
    const counts = progressCounts(progress.file);
    const next = progress.next;
    const evidence = next ? evidenceNeeded(progress.file, next) : null;
    const summary = next
      ? `${progress.created ? 'Review started' : 'Review resumed'} for build ${progress.file.buildName || buildIdToReview}: ${counts.reviewed} of ${counts.total} change group(s) judged. Next is ${next.id}: ${next.summary}.${
          evidence ? ` Evidence still needed for areas ${evidence.area_ids.join(', ')} of screenshot ${evidence.screenshot_id}.` : ''
        }`
      : `All ${counts.total} change group(s) of build ${progress.file.buildName || buildIdToReview} are judged; smartui_finish_review gives the result.`;
    return {
      summary,
      data: { build_id: buildIdToReview, progress: counts, next_group: next ? presentGroup(next) : null, evidence_needed: evidence },
    };
  },
});

export const submitReviewFinding = defineTool({
  name: 'smartui_submit_review_finding',
  title: 'Record a finding in a SmartUI build review',
  description:
    'Record the verdict for one change group of a review: bug (something is visibly wrong), expected (an intended ' +
    'change; reason must cite a pull request, ticket, commit or the user\'s words) or dynamic (content that changes on ' +
    'every run, with an optional region to mask). Refused until evidence for the group was fetched with ' +
    'smartui_get_change_evidence, and moves over 3px cannot be dynamic. Saved in the local review file only.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      group_id: groupId,
      verdict: z.enum(VERDICTS).describe('bug, expected or dynamic'),
      description: z.string().trim().min(5).max(1000).describe('What changed, in plain words'),
      reason: z.string().trim().max(1000).optional().describe('For expected: the pull request, ticket, commit or user statement it comes from'),
      region_x: z.number().int().min(0).optional().describe('For dynamic: left edge of the region to mask, in current-screenshot pixels'),
      region_y: z.number().int().min(0).optional().describe('For dynamic: top edge of the region'),
      region_width: z.number().int().min(1).optional().describe('For dynamic: region width'),
      region_height: z.number().int().min(1).optional().describe('For dynamic: region height'),
    })
    .strict(),
  hints: WRITES_LOCAL_FILE,
  pageContent: true,
  async run(input, context) {
    const parts = [input.region_x, input.region_y, input.region_width, input.region_height];
    if (parts.some((p) => p !== undefined) && !parts.every((p) => p !== undefined)) {
      throw new InvalidInputError('Give all of region_x, region_y, region_width and region_height, or none.');
    }
    const region = parts.every((p) => p !== undefined)
      ? { x: input.region_x!, y: input.region_y!, width: input.region_width!, height: input.region_height! }
      : undefined;
    const progress = await context.review.submit(input.project_id, input.build_id, input.group_id, {
      verdict: input.verdict,
      description: input.description,
      reason: input.reason,
      region,
    });
    const counts = progressCounts(progress.file);
    const next = progress.next;
    return {
      summary: `Recorded ${input.verdict} for ${input.group_id}. ${counts.reviewed} of ${counts.total} judged.${next ? ` Next is ${next.id}: ${next.summary}.` : ' All groups are judged.'}`,
      data: { progress: counts, next_group: next ? presentGroup(next) : null, evidence_needed: next ? evidenceNeeded(progress.file, next) : null },
    };
  },
});

export const finishReview = defineTool({
  name: 'smartui_finish_review',
  title: 'Get the result of a SmartUI build review',
  description:
    'Get the outcome of a review: fail when any change is a bug, pass when every change is expected or dynamic, ' +
    'needs_person otherwise. Lists each distinct change once with its verdict, and the proposed actions (screenshots ' +
    'to approve or reject, regions to add) for the user to confirm before they are carried out. Read-only.',
  input: z.object({ project_id: projectId, build_id: buildId }).strict(),
  hints: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
  pageContent: true,
  async run(input, context) {
    const { file, summary } = await context.review.finish(input.project_id, input.build_id);
    return {
      summary: `Review of ${file.buildName || input.build_id}: ${summary.outcome}. ${summary.reviewed} of ${summary.total} change group(s) judged; propose approving ${summary.approve.length}, rejecting ${summary.reject.length} and adding ${summary.regions.length} region(s).`,
      data: {
        outcome: summary.outcome,
        progress: progressCounts(file),
        changes: file.groups.map((g) => ({
          group_id: g.id,
          summary: g.summary,
          verdict: g.finding?.verdict ?? null,
          description: g.finding?.description ?? null,
          reason: g.finding?.reason ?? null,
          screenshots: g.members.map((m) => ({ screenshot_id: m.screenshotId, name: m.screenshotName, variant: m.variant })),
        })),
        proposed_actions: {
          approve_screenshot_ids: summary.approve,
          reject_screenshot_ids: summary.reject,
          regions: summary.regions.map((r) => ({ screenshot_id: r.screenshotId, rect: r.rect, group_id: r.groupId })),
        },
        needs_person: summary.needsPerson.map((n) => ({ group_id: n.groupId, why: n.why })),
      },
    };
  },
});

export const resetReview = defineTool({
  name: 'smartui_reset_review',
  title: 'Delete a saved SmartUI build review',
  description:
    'Delete the local review file of a build, with all its findings and the image crops saved for it, so the next ' +
    'smartui_get_review_next plans the review from scratch. Nothing in SmartUI is changed.',
  input: z.object({ project_id: projectId, build_id: buildId }).strict(),
  hints: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
  async run(input, context) {
    const removed = await context.review.reset(input.project_id, input.build_id);
    return { summary: removed ? `Deleted the saved review of build ${input.build_id}.` : `There was no saved review of build ${input.build_id}.`, data: { deleted: removed } };
  },
});

async function latestBuildId(context: ToolContext, project: string): Promise<string> {
  return requireFound(await context.api.getLatestBuild(project), `Project ${project} has no builds.`).id;
}

function progressCounts(file: ReviewFile) {
  const reviewed = file.groups.filter((g) => g.finding).length;
  return { total: file.groups.length, reviewed, remaining: file.groups.length - reviewed, beyond_limit: file.truncatedGroups };
}

function presentGroup(group: ReviewGroup) {
  return {
    group_id: group.id,
    kind: group.kind,
    summary: group.summary,
    labels: group.labels,
    largest_move_px: group.largestMovePx,
    screenshots: group.members.map((m) => ({ screenshot_id: m.screenshotId, name: m.screenshotName, variant: m.variant, area_ids: m.areaIds })),
  };
}

function evidenceNeeded(file: ReviewFile, group: ReviewGroup) {
  const representative = group.members[0];
  if (!representative || representative.areaIds.length === 0) return null;
  const seen = new Set(file.evidence[representative.screenshotId] ?? []);
  const missing = representative.areaIds.filter((id) => !seen.has(id));
  return missing.length > 0 ? { screenshot_id: representative.screenshotId, area_ids: missing } : null;
}
