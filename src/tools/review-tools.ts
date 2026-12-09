import { z } from 'zod/v4';
import { InvalidInputError } from '../errors.js';
import { defineTool, type ToolContext } from '../mcp/tool.js';
import { VERDICTS, type ReviewFile, type ReviewGroup } from '../review/model.js';
import { describeChange, missingEvidence, type BuildChange } from '../review/verdicts.js';
import type { ReviewProgress } from '../services/review-service.js';
import { requireFound } from '../smartui/smartui-api.js';
import { rulesPart } from './ai-summary-tools.js';
import { buildId, projectId } from './inputs.js';

// Starting a review writes a local review file, so these tools are not read-only; nothing in SmartUI changes.
const WRITES_LOCAL_FILE = { readOnly: false, destructive: false, idempotent: true, openWorld: false };

const groupId = z.string().regex(/^g\d{1,4}(-[0-9a-f]{12})?$/).describe('Group id such as g2 or g2-5f3a1c9b2e7d, exactly as smartui_get_review_next returned it; it also says which review of the build the group is in');

// Which review of the build a call is about: the one of the whole build when both are left out.
const reviewScope = {
  screenshot_name: z.string().trim().min(1).max(300).optional().describe('For a review of one screenshot name: the screenshot_name given to smartui_get_review_next. Leave out for the review of the whole build'),
  variant: z.string().trim().min(1).max(100).optional().describe('For a review of one variant: the variant given to smartui_get_review_next'),
};

const scopeOf = (input: { screenshot_name?: string | undefined; variant?: string | undefined }) => ({ screenshotName: input.screenshot_name, variant: input.variant });

function scopeLabel(scope: { screenshotName: string | null; variant: string | null }): string {
  const parts = [scope.screenshotName ? `screenshot "${scope.screenshotName}"` : '', scope.variant ? `variant "${scope.variant}"` : ''].filter(Boolean);
  return parts.length > 0 ? parts.join(' and ') : 'the whole build';
}

export const getReviewNext = defineTool({
  name: 'smartui_get_review_next',
  title: 'Start or continue a SmartUI build review',
  description:
    'The way to review a build, to see what changed in it, or to get a summary of it. Changes are grouped so the same ' +
    'change on every browser, viewport or page is judged once, and ordered worst first. When the build has a stored ' +
    'SmartUI AI summary, the groups and an overview (written summary, risk score, likely bugs) come from it ' +
    '(grouped_by: ai_summary); otherwise the review groups the page changes itself (grouped_by: page_changes). ' +
    'Returns the overview, the next unjudged group (with example_url, which opens an example of the change in the ' +
    'SmartUI dashboard) and the screenshot areas whose evidence is needed before a ' +
    'finding is accepted. Progress is kept in a local file, so a review can be resumed. screenshot_name or variant ' +
    'reviews that page on its own, beside the review of the whole build: each has its own groups, findings and ' +
    'result, and neither discards the other. Its group ids say which review they belong to, so ' +
    'smartui_submit_review_finding needs only the group_id; give the same screenshot_name and variant to ' +
    'smartui_finish_review (scope in the result repeats them). A resumed review ' +
    'whose build was uploaded or compared again since it was planned says so in ' +
    'build_changed: its groups are out of date, and restart: true plans it again. restart discards the findings ' +
    'recorded so far, and asks the user first when there are any. Nothing in SmartUI is changed, and no AI credits are spent.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId.optional().describe('Build id; leave out to review the latest build'),
      screenshot_name: z.string().trim().min(1).max(300).optional().describe('Review only this screenshot name, as a review of its own beside the one of the whole build'),
      variant: z.string().trim().min(1).max(100).optional().describe('Review only variants matching this, e.g. "chrome 1280"'),
      restart: z.boolean().default(false).describe('Discard the saved review of this build, findings included, and plan it again'),
    })
    .strict(),
  hints: WRITES_LOCAL_FILE,
  // Planning a review destroys nothing, unless it is a restart of one that already holds findings: that asks first.
  write: {
    local: true,
    async describe(input, context) {
      if (!input.restart) return null;
      const saved = await context.review.saved(input.project_id, input.build_id ?? (await latestBuildId(context, input.project_id)), scopeOf(input));
      const judged = saved?.groups.filter((g) => g.finding !== null).length ?? 0;
      if (!saved || judged === 0) return null;
      const which = saved.scope.screenshotName || saved.scope.variant ? `${scopeLabel(saved.scope)} in build` : 'build';
      return `Discard the review of ${which} "${saved.buildName || saved.buildId}" and plan it again: ${judged} of ${saved.groups.length} change group(s) have findings, and they are removed. Nothing in SmartUI changes.`;
    },
  },
  async run(input, context) {
    const buildIdToReview = input.build_id ?? (await latestBuildId(context, input.project_id));
    const progress = await context.review.next(
      { projectId: input.project_id, buildId: buildIdToReview, screenshotName: input.screenshot_name, variant: input.variant },
      input.restart,
    );
    const counts = progressCounts(progress.file);
    const next = progress.next;
    const evidence = next ? evidenceNeeded(progress.file, next) : null;
    const scope = progress.file.scope;
    const of = scope.screenshotName || scope.variant ? ` (${scopeLabel(scope)} only)` : '';
    const discarded = progress.discardedFindings > 0 ? `${progress.discardedFindings} finding(s) of the earlier review were discarded. ` : '';
    const ai = progress.file.aiSummary;
    const how = ai ? `, grouped from its AI summary (risk ${ai.riskBand ?? 'not scored'}${ai.riskScore === null ? '' : `, ${ai.riskScore} of 100`})` : '';
    const stale = progress.changed ? `${describeChange(progress.changed)} Its groups are out of date; call again with restart: true to plan it again (the findings recorded so far are discarded). ` : '';
    const summary = next
      ? `${stale}${discarded}${progress.created ? 'Review started' : 'Review resumed'} for build ${progress.file.buildName || buildIdToReview}${of}${how}: ${counts.reviewed} of ${counts.total} change group(s) judged. Next is ${next.id}: ${next.summary}.${
          evidence ? ` Evidence still needed for areas ${evidence.area_ids.join(', ')} of screenshot ${evidence.screenshot_id}.` : ''
        }`
      : `${stale}${discarded}All ${counts.total} change group(s) of build ${progress.file.buildName || buildIdToReview}${of} are judged; smartui_finish_review gives the result.`;
    return {
      summary,
      data: {
        build_id: buildIdToReview,
        scope: { screenshot_name: scope.screenshotName, variant: scope.variant },
        ...(progress.changed ? { build_changed: presentChange(progress.changed) } : {}),
        ...(progress.discardedFindings > 0 ? { discarded_findings: progress.discardedFindings } : {}),
        grouped_by: progress.file.groupedBy,
        ...aiPart(progress),
        progress: counts,
        next_group: next ? presentGroup(next, exampleUrl(context, progress.file, next, await context.api.projectGdpr(progress.file.projectId))) : null,
        evidence_needed: evidence,
      },
    };
  },
});

export const submitReviewFinding = defineTool({
  name: 'smartui_submit_review_finding',
  title: 'Record a finding in a SmartUI build review',
  description:
    'Record the verdict for one change group of a review: bug (something is visibly wrong), expected (an intended ' +
    'change; reason must cite a pull request, ticket, commit or the user\'s words) or dynamic (content that changes on ' +
    'every run; reason must say what it is and why it varies, with an optional region to mask). Refused until the ' +
    'evidence the review asks for was fetched with smartui_get_change_evidence; a group from the AI summary needs it ' +
    'for one screenshot of every page in the group. dynamic is also refused until smartui_get_screenshot_history ' +
    'was read for those screenshots without element_ids, unless that history shows the changed text differed ' +
    'between most of the builds looked at and at least twice (a text that was edited, or a project with too few ' +
    'earlier builds, is not dynamic), and for moves over 3px. Saved in the local review file only.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      group_id: groupId,
      verdict: z.enum(VERDICTS).describe('bug, expected or dynamic'),
      description: z.string().trim().min(5).max(1000).describe('What changed, in plain words'),
      reason: z.string().trim().max(1000).optional().describe('For expected: the pull request, ticket, commit or user statement it comes from. For dynamic: what the content is and why it differs on every run'),
      region_x: z.number().int().min(0).optional().describe('For dynamic: left edge of the region to mask, in current-screenshot pixels'),
      region_y: z.number().int().min(0).optional().describe('For dynamic: top edge of the region'),
      region_width: z.number().int().min(1).optional().describe('For dynamic: region width'),
      region_height: z.number().int().min(1).optional().describe('For dynamic: region height'),
    })
    .strict(),
  hints: WRITES_LOCAL_FILE,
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
      data: { progress: counts, next_group: next ? presentGroup(next, exampleUrl(context, progress.file, next, await context.api.projectGdpr(progress.file.projectId))) : null, evidence_needed: next ? evidenceNeeded(progress.file, next) : null },
    };
  },
});

export const finishReview = defineTool({
  name: 'smartui_finish_review',
  title: 'Get the result of a SmartUI build review',
  description:
    'Get the outcome of a review: fail when any change is a bug, pass when every change is expected or dynamic, ' +
    'needs_person otherwise. Lists each distinct change once with its verdict and example_url, which opens an example ' +
    'of it in the SmartUI dashboard (build_dashboard_url opens the build); give the user these links with the ' +
    'result. Also lists the proposed actions for the user ' +
    'to confirm before they are carried out: screenshots to reject, and, once every group is judged, screenshots to ' +
    'approve, regions given with a dynamic finding, and propose_regions_for: the other dynamic changes, each as the ' +
    'screenshot_id, area_ids and (when known) element_ids to pass to smartui_propose_regions for regions on the page ' +
    'elements. While groups are unjudged, approvals and regions are left out; when the build changed after the ' +
    'review was planned, nothing is proposed and the outcome is needs_person. withheld says why and what to do. Read-only.',
  input: z.object({ project_id: projectId, build_id: buildId, ...reviewScope }).strict(),
  hints: { readOnly: true, destructive: false, idempotent: true, openWorld: false },
  async run(input, context) {
    const { file, summary, changed } = await context.review.finish(input.project_id, input.build_id, scopeOf(input));
    const gdpr = await context.api.projectGdpr(file.projectId);
    const buildUrl = context.links.build({ projectId: file.projectId, gdpr }, file.buildName);
    const example = (group: ReviewGroup) => exampleUrl(context, file, group, gdpr);
    const scopeLabel = [file.scope.screenshotName ? `screenshot "${file.scope.screenshotName}"` : '', file.scope.variant ? `variant "${file.scope.variant}"` : '']
      .filter(Boolean)
      .join(' and ');
    const scopeNote = scopeLabel ? ` Scope: ${scopeLabel}.` : '';
    return {
      summary: `Review of ${file.buildName || input.build_id}:${scopeNote} ${summary.outcome}. ${summary.reviewed} of ${summary.total} change group(s) judged; propose rejecting ${summary.reject.length}${
        summary.withheld ? `. ${summary.withheld}` : `, approving ${summary.approve.length}, adding ${summary.regions.length} region(s) and asking smartui_propose_regions about ${summary.regionAreas.length} dynamic change(s).`
      }`,
      data: {
        outcome: summary.outcome,
        ...(buildUrl ? { build_dashboard_url: buildUrl } : {}),
        ...(changed ? { build_changed: presentChange(changed) } : {}),
        scope: { screenshot_name: file.scope.screenshotName, variant: file.scope.variant },
        progress: progressCounts(file),
        grouped_by: file.groupedBy,
        changes: file.groups.map((g) => ({
          group_id: g.id,
          ...(g.ai ? { ai_group_id: g.ai.groupId } : {}),
          summary: g.summary,
          verdict: g.finding?.verdict ?? null,
          description: g.finding?.description ?? null,
          reason: g.finding?.reason ?? null,
          ...(example(g) ? { example_url: example(g) } : {}),
          screenshots: g.members.map((m) => ({ screenshot_id: m.screenshotId, name: m.screenshotName, variant: m.variant })),
        })),
        proposed_actions: {
          approve_screenshot_ids: summary.approve,
          reject_screenshot_ids: summary.reject,
          regions: summary.regions.map((r) => ({ screenshot_id: r.screenshotId, rect: r.rect, group_id: r.groupId })),
          propose_regions_for: summary.regionAreas.map((r) => ({ screenshot_id: r.screenshotId, area_ids: r.areaIds, ...(r.elementIds.length > 0 ? { element_ids: r.elementIds } : {}), group_id: r.groupId })),
          ...(summary.withheld ? { withheld: summary.withheld } : {}),
        },
        needs_person: summary.needsPerson.map((n) => ({ group_id: n.groupId, why: n.why })),
      },
    };
  },
});


async function latestBuildId(context: ToolContext, project: string): Promise<string> {
  return requireFound(await context.api.getLatestBuild(project), `Project ${project} has no builds.`).id;
}

// The build's AI summary as the review used it. A stored one is repeated on every call, since it is the overview of
// the build; what rules hid and the project's rules are read only when the review is planned.
function aiPart(progress: ReviewProgress) {
  const stored = progress.file.aiSummary;
  const fresh = progress.ai;
  if (!stored) {
    if (!fresh) return {};
    const state = fresh.state === 'processing' ? 'processing' : 'none';
    return {
      ai_summary: {
        state,
        status: fresh.status.status || 'never-analysed',
        note:
          state === 'processing'
            ? 'An AI summary of this build is being made; this review grouped the changes itself. restart: true plans it again once the summary is ready.'
            : 'This build has no stored AI summary, so the review grouped the page changes itself. smartui_ai_summary_action with action generate makes one; it spends AI credits and asks the user first.',
      },
    };
  }
  const hidden = (fresh?.hidden ?? []).flatMap((rule) => rule.changes.map((c) => ({ change_id: c.changeId, title: c.title, screenshot_id: c.screenshotId, screenshot: c.screenshotName, hidden_by_rule_id: rule.ruleId, rule: rule.title })));
  return {
    ai_summary: {
      state: 'ready',
      status: stored.status,
      summary: stored.text,
      risk_score: stored.riskScore,
      risk_band: stored.riskBand,
      screenshots_analysed: stored.screenshotsAnalysed,
      screenshots_with_likely_bugs: stored.screenshotsWithLikelyBugs,
      note: 'Written by SmartUI Visual AI: a guide to where to look, not a verdict.',
      ...(hidden.length > 0 ? { hidden_changes: hidden.slice(0, MAX_HIDDEN), ...(hidden.length > MAX_HIDDEN ? { more_hidden_changes: hidden.length - MAX_HIDDEN } : {}) } : {}),
      ...(fresh ? rulesPart(fresh) : {}),
    },
  };
}

const MAX_HIDDEN = 20;

function progressCounts(file: ReviewFile) {
  const reviewed = file.groups.filter((g) => g.finding).length;
  return { total: file.groups.length, reviewed, remaining: file.groups.length - reviewed, beyond_limit: file.truncatedGroups };
}

// One address per change, so a person can open an example of it and check what the agent says about it.
function exampleUrl(context: ToolContext, file: ReviewFile, group: ReviewGroup, gdpr: boolean | null): string | null {
  const member = group.members[0];
  if (!member) return null;
  // A page of a PDF is named "<document>#<page>" and opened through its document.
  const page = member.document ? member.screenshotName.match(/^(.+)#(\d+)$/) : null;
  if (member.document && !page) return null;
  const document = page ? { name: page[1]!, page: Number(page[2]) } : null;
  // An omni build is in an omni project, so a review planned before the category was recorded still gets its links.
  const category = file.projectCategory ?? (file.buildType === 'omni' ? 'omni' : null);
  return context.links.screenshot({ projectId: file.projectId, buildId: file.buildId, category, gdpr }, { id: member.screenshotId, name: member.screenshotName, document });
}

function presentGroup(group: ReviewGroup, example: string | null) {
  return {
    group_id: group.id,
    kind: group.kind,
    summary: group.summary,
    ...(example ? { example_url: example } : {}),
    labels: group.labels,
    largest_move_px: group.largestMovePx,
    ...(group.ai
      ? {
          ai: {
            group_id: group.ai.groupId,
            category: group.ai.category,
            change_type: group.ai.changeType,
            element_type: group.ai.elementType,
            likely_bug: group.ai.likelyBug,
            ...(group.ai.bugSignals.length > 0 ? { bug_signals: group.ai.bugSignals } : {}),
            ...(group.ai.action ? { action_taken: { action: group.ai.action, action_id: group.ai.actionId } } : {}),
          },
        }
      : {}),
    screenshots: group.members.map((m) => ({ screenshot_id: m.screenshotId, name: m.screenshotName, variant: m.variant, area_ids: m.areaIds })),
  };
}

function evidenceNeeded(file: ReviewFile, group: ReviewGroup) {
  const missing = missingEvidence(file, group);
  return missing ? { screenshot_id: missing.screenshotId, area_ids: missing.areaIds } : null;
}

const MAX_CHANGED_IDS = 20;

function presentChange(changed: BuildChange) {
  return {
    note: `${describeChange(changed)} The groups of this review are out of date: call smartui_get_review_next with restart: true to plan it again. The findings recorded so far are discarded.`,
    screenshots_changed: changed.changedScreenshotIds.length,
    screenshots_now_open: changed.newOpenScreenshotIds.length,
    changed_screenshot_ids: changed.changedScreenshotIds.slice(0, MAX_CHANGED_IDS),
    now_open_screenshot_ids: changed.newOpenScreenshotIds.slice(0, MAX_CHANGED_IDS),
  };
}
