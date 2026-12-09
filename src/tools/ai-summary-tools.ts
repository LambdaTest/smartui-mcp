import { z } from 'zod/v4';
import { ID_PATTERN } from '../constants/index.js';
import { InvalidInputError, NotFoundError } from '../errors.js';
import { defineTool, READ_ONLY, type Described, type ToolContext } from '../mcp/tool.js';
import type { ActionsService, AISummaryView } from '../services/actions-service.js';
import type { Screenshot } from '../domain/types.js';
import { requireFound, type AIIgnoreRule, type AISummaryChange } from '../smartui/smartui-api.js';
import { quoted } from './action-tools.js';
import { buildId, projectId, screenshotId } from './inputs.js';
import { presentScreenshot } from './present.js';

const MAX_GROUPS = 40;
const MAX_SCREENSHOTS = 5;
const MAX_BOXES = 4;
const MAX_RULES = 20;
const MAX_HIDDEN = 20;

const WHY_NO_SUMMARY: Record<string, string> = {
  '': 'this build was never analysed',
  'not-generated': 'none was made for this build',
  failed: 'the last attempt failed',
  'insufficient-credits': 'the organisation ran out of Visual AI credits',
  'credit-limit-reached': 'the organisation reached its Visual AI credit limit',
};

// Said wherever a rule is shown or made, because the two are easy to take for each other.
const RULE_IS_NOT_A_REGION =
  'An AI ignore rule only leaves matching changes out of the AI summary of later builds. The screenshots are still compared and still need review; to stop a change failing a build, use an ignore region (smartui_edit_region).';

function presentGroup(change: AISummaryChange) {
  return {
    group_id: change.groupId,
    title: change.title,
    ...(change.description && change.description !== change.title ? { description: change.description } : {}),
    change_type: change.changeType,
    element_type: change.elementType,
    likely_bug: change.likelyBug,
    ...(change.bugSignals.length > 0 ? { bug_signals: change.bugSignals } : {}),
    ...(change.likelyBugs.length > 0 ? { likely_bug_changes: change.likelyBugs.map((bug) => ({ change_id: bug.changeId, title: bug.title })) } : {}),
    ...(change.action ? { action_taken: { action: change.action, action_id: change.actionId } } : {}),
    ...(change.ignoredChanges.length > 0 ? { ignored_changes: change.ignoredChanges.map((c) => ({ change_id: c.changeId, action_id: c.actionId })) } : {}),
    screenshot_count: change.screenshotCount,
    screenshots: change.screenshots.slice(0, MAX_SCREENSHOTS).map((shot) => ({
      screenshot_id: shot.id,
      name: shot.name,
      browser: shot.browser,
      viewport: shot.viewport,
      boxes: shot.boxes.slice(0, MAX_BOXES),
      ...(shot.boxes.length > MAX_BOXES ? { more_boxes: shot.boxes.length - MAX_BOXES } : {}),
    })),
  };
}

export function presentRule(rule: AIIgnoreRule) {
  return {
    rule_id: rule.ruleId,
    title: rule.title,
    // group: every change of that kind on these screenshots; change: one change, matched by browser, viewport and place
    scope: rule.scope,
    category: rule.category,
    screenshots: rule.screenshotNames,
    ...(rule.browser ? { browser: rule.browser } : {}),
    ...(rule.viewport ? { viewport: rule.viewport } : {}),
    made_on_build_id: rule.buildId,
    created_by: rule.createdBy,
    created_at: rule.createdAt,
  };
}

export function rulesPart(view: Pick<AISummaryView, 'rules'>) {
  if (view.rules === null) return { ignore_rules_unavailable: true };
  if (view.rules.length === 0) return {};
  return {
    ignore_rules: view.rules.slice(0, MAX_RULES).map(presentRule),
    ...(view.rules.length > MAX_RULES ? { more_ignore_rules: view.rules.length - MAX_RULES } : {}),
    ignore_rules_note: RULE_IS_NOT_A_REGION,
  };
}

function buildOutput(view: AISummaryView) {
  const name = quoted(view.build.name || view.build.id);
  const base = { build_id: view.build.id, state: view.state, status: view.status.status || 'never-analysed', ...(view.status.reason ? { reason: view.status.reason } : {}) };
  if (view.state === 'processing') {
    const left = view.status.pendingScreenshots;
    return {
      summary: `Build ${name}: the AI summary is still being made${left > 0 ? `, ${left} screenshot(s) to go` : ''}. smartui_get_review_next with restart: true reads it in a minute.`,
      data: { ...base, ...rulesPart(view) },
    };
  }
  if (view.state === 'none' || !view.summary) {
    const why = WHY_NO_SUMMARY[view.status.status] ?? `its status is ${view.status.status}`;
    return {
      summary: `Build ${name} has no AI summary: ${why}. smartui_ai_summary_action with action generate makes one; it spends AI credits and asks the user first.`,
      data: { ...base, ...rulesPart(view) },
    };
  }
  const { summary } = view;
  let room = MAX_GROUPS;
  let total = 0;
  const groups: Record<string, unknown[]> = {};
  for (const [category, changes] of Object.entries(summary.categories)) {
    total += changes.length;
    const kept = changes.slice(0, Math.max(0, room));
    room -= kept.length;
    if (kept.length > 0) groups[category] = kept.map(presentGroup);
  }
  const bugs = Object.values(summary.categories).flat().filter((change) => change.likelyBug).length;
  const risk = summary.riskBand ? `risk ${summary.riskBand}${summary.riskScore === null ? '' : ` (${summary.riskScore} of 100)`}` : 'risk not scored';
  const hidden = view.hidden.flatMap((rule) => rule.changes.map((c) => ({ change_id: c.changeId, title: c.title, screenshot_id: c.screenshotId, screenshot: c.screenshotName, hidden_by_rule_id: rule.ruleId, rule: rule.title })));
  return {
    summary: `Build ${name}: ${risk}. ${total} group(s) of changes on ${summary.classifiedScreenshots ?? '?'} screenshot(s), ${bugs} flagged as likely bugs${hidden.length > 0 ? `, ${hidden.length} change(s) hidden by ignore rules` : ''}. Written by SmartUI Visual AI: a guide to where to look, not a verdict.`,
    data: {
      ...base,
      summary: summary.text,
      risk_score: summary.riskScore,
      risk_band: summary.riskBand,
      screenshots_analysed: summary.classifiedScreenshots,
      screenshots_with_likely_bugs: summary.likelyBugScreenshots,
      credits_used: summary.creditsUsed,
      groups_by_category: groups,
      ...(total > MAX_GROUPS ? { more_groups: total - MAX_GROUPS } : {}),
      ...(hidden.length > 0 ? { hidden_changes: hidden.slice(0, MAX_HIDDEN), ...(hidden.length > MAX_HIDDEN ? { more_hidden_changes: hidden.length - MAX_HIDDEN } : {}) } : {}),
      ...rulesPart(view),
    },
  };
}

const ACTIONS = ['generate', 'approve_group', 'reject_group', 'ignore_group', 'ignore_change', 'undo', 'delete_rule', 'list_rules'] as const;
type Action = (typeof ACTIONS)[number];

// The one id each action needs besides the build.
const NEEDS: Record<Action, 'group_id' | 'change_id' | 'action_id' | 'rule_id' | null> = {
  generate: null,
  approve_group: 'group_id',
  reject_group: 'group_id',
  ignore_group: 'group_id',
  ignore_change: 'change_id',
  undo: 'action_id',
  delete_rule: 'rule_id',
  list_rules: null,
};

const anId = (what: string) => z.string().regex(ID_PATTERN, `${what} must be an id returned by a SmartUI tool`).optional();

const actionInput = z
  .object({
    project_id: projectId,
    build_id: buildId,
    action: z
      .enum(ACTIONS)
      .describe(
        'generate: make the summary (spends AI credits). approve_group / reject_group: approve or reject every screenshot of a group. ' +
          'ignore_group / ignore_change: make an AI ignore rule from a group or from one change. undo: take back an approve, reject or ignore by its action_id. ' +
          'delete_rule: delete an AI ignore rule by its rule_id. list_rules: list the project\'s AI ignore rules; it changes nothing and needs no id',
      ),
    group_id: anId('group_id').describe('For approve_group, reject_group and ignore_group: ai.group_id of a group from smartui_get_review_next'),
    change_id: anId('change_id').describe('For ignore_change: change_id of one change from smartui_get_ai_diff'),
    action_id: anId('action_id').describe('For undo: from the result of the action, or action_taken on a group or change'),
    rule_id: anId('rule_id').describe('For delete_rule: from action list_rules'),
    include_decided: z
      .boolean()
      .optional()
      .describe(
        "For approve_group and reject_group: true to go ahead when some of the group's screenshots already have another decision, which the group action changes too. Refused otherwise",
      ),
  })
  .strict();

type ActionInput = z.infer<typeof actionInput>;

const WHERE_TO_READ = {
  group_id: 'It is ai.group_id of a group in smartui_get_review_next, when the review was grouped from the AI summary.',
  change_id: 'Read change ids from smartui_get_ai_diff for the screenshot.',
  action_id: 'It is in the result of the action, and in action_taken on the group or change.',
  rule_id: 'List the rules with action list_rules.',
} as const;

// Each action takes exactly its own id, so a call cannot mean two things.
function idFor(input: ActionInput): string {
  const needed = NEEDS[input.action];
  const given = (['group_id', 'change_id', 'action_id', 'rule_id'] as const).filter((field) => input[field] !== undefined);
  const extra = given.filter((field) => field !== needed);
  if (extra.length > 0) {
    throw new InvalidInputError(`action ${input.action} does not take ${extra.join(' or ')}.`, needed ? `Give ${needed} only.` : 'Give project_id, build_id and action only.');
  }
  if (!needed) return '';
  const value = input[needed];
  if (!value) throw new InvalidInputError(`action ${input.action} needs ${needed}.`, WHERE_TO_READ[needed]);
  return value;
}

// The group's screenshots that already have another decision would be overturned by the group action, which SmartUI
// applies to the whole group. That is refused unless include_decided says to go ahead, as for a status change by name.
async function groupDecision(actions: ActionsService, input: ActionInput, groupId: string, decision: 'approve' | 'reject') {
  const found = await actions.aiGroupDecision(input.project_id, input.build_id, groupId, decision);
  if (found.overturned.length > 0 && !input.include_decided) {
    throw new InvalidInputError(
      `${found.overturned.length} of the ${found.group.screenshots.length} screenshot(s) of group ${quoted(found.group.title)} already have another decision: ${decidedList(found.overturned)}. The group action ${decision === 'approve' ? 'approves' : 'rejects'} every screenshot of the group, so they would be ${decision === 'approve' ? 'approved' : 'rejected'} too. Nothing was changed.`,
      `Pass include_decided: true to change them as well, or decide the other screenshots by name with smartui_set_screenshot_status, which leaves decided screenshots alone.`,
    );
  }
  return found;
}

function decidedList(screenshots: readonly Screenshot[]): string {
  const shown = screenshots.slice(0, 20).map((s) => `${quoted(s.name)} (${[s.browser, s.viewport].filter(Boolean).join(' ')}, ${s.status})`);
  const more = screenshots.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

function presentDecided(screenshot: Screenshot) {
  return { screenshot_id: screenshot.id, name: screenshot.name, browser: screenshot.browser, viewport: screenshot.viewport, status_before: screenshot.status };
}

function shotsOf(group: AISummaryChange): string {
  const shown = group.screenshots.slice(0, 20).map((s) => `${quoted(s.name)} (${[s.browser, s.viewport].filter(Boolean).join(' ')})`);
  const more = group.screenshots.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

async function describeAction(input: ActionInput, context: ToolContext): Promise<string | Described | null> {
  const id = idFor(input);
  const { api, actions } = context;
  const at = [input.project_id, input.build_id] as const;
  switch (input.action) {
    case 'generate': {
      const build = requireFound(await api.getBuild(...at), `Build ${input.build_id} was not found in project ${input.project_id}.`);
      // Nothing is started or spent when a summary is stored or already being made, so there is nothing to agree to.
      const status = await api.getAISummaryStatus(...at);
      if (status.stored || status.status === 'inprogress') return null;
      return `Generate the SmartUI Visual AI summary of build ${quoted(build.name || build.id)}, which analyses every changed screenshot in it. This spends AI credits from the organisation.`;
    }
    case 'approve_group':
    case 'reject_group': {
      const approve = input.action === 'approve_group';
      const { build, group, overturned } = await groupDecision(actions, input, id, approve ? 'approve' : 'reject');
      const overturning = overturned.length > 0 ? ` ${overturned.length} of them already have another decision and will be ${approve ? 'approved' : 'rejected'} too: ${decidedList(overturned)}.` : '';
      // A group can cover every changed screenshot, so it is a bulk change: a no-confirmation client may not self-confirm it, and the question is bound to these screenshot ids.
      return {
        action: `${approve ? 'Approve' : 'Reject'} the ${group.screenshots.length} screenshot(s) of the AI summary group ${quoted(group.title)}. ${approve ? 'Their changes are accepted.' : 'Their changes are marked as bugs.'}${overturning} A screenshot is approved or rejected as a whole, with every change on it, not only this group's. Build: ${quoted(build.name || build.id)}. Screenshots: ${shotsOf(group)}.`,
        plan: { screenshotIds: group.screenshots.map((s) => s.id), overturnedIds: overturned.map((s) => s.id) },
        bulk: true,
      };
    }
    case 'ignore_group': {
      const { build, category, group } = await actions.aiGroup(...at, id);
      return `Make an AI ignore rule from the group ${quoted(group.title)} (${category}). ${RULE_IS_NOT_A_REGION} It applies to these screenshots of the project, from the next build on: ${shotsOf(group)}. Build: ${quoted(build.name || build.id)}.`;
    }
    case 'ignore_change': {
      const screenshotOfChange = id.slice(0, id.lastIndexOf(':'));
      if (!screenshotOfChange) throw new InvalidInputError(`"${id}" is not a change_id.`, WHERE_TO_READ.change_id);
      const { screenshot, changes } = await actions.aiScreenshotChanges({ projectId: input.project_id, buildId: input.build_id, screenshotId: screenshotOfChange });
      const change = changes?.find((c) => c.changeId === id);
      if (!change) throw new NotFoundError(`The AI summary has no change ${id}.`, WHERE_TO_READ.change_id);
      return `Make an AI ignore rule from one change, ${quoted(change.title)}, on ${quoted(screenshot.name)} (${[screenshot.browser, screenshot.viewport].filter(Boolean).join(' ')}). ${RULE_IS_NOT_A_REGION}`;
    }
    case 'undo': {
      const found = await actions.aiActionOf(...at, id);
      const what = found ? found.what : `AI summary action ${id}`;
      return `Undo ${what}. An approve or reject is taken back for the screenshots still in that state, which return to changes found; an ignore deletes its rule.`;
    }
    // Reading the rules changes nothing, so there is nothing to agree to.
    case 'list_rules':
      return null;
    case 'delete_rule': {
      const rule = requireFound(await api.getAIIgnoreRule(input.project_id, id), `Project ${input.project_id} has no AI ignore rule ${id}.`);
      if (rule.status && rule.status !== 'active') throw new InvalidInputError(`AI ignore rule ${id} is already deleted.`);
      return `Delete the AI ignore rule ${quoted(rule.title)}${rule.createdBy ? `, made by ${quoted(rule.createdBy)}` : ''}. The changes it hid show again in this build's AI summary and in later builds.`;
    }
  }
}

export const aiSummaryAction = defineTool({
  name: 'smartui_ai_summary_action',
  title: 'Act on the AI summary of a build',
  description:
    'One action on a build\'s AI summary, chosen with action. generate makes the summary when none is stored (spends ' +
    'AI credits; waits up to 40 seconds). approve_group and reject_group approve or reject every screenshot of one ' +
    'group, as a whole screenshot each; when some of them already have another decision it is refused unless ' +
    'include_decided is true, and the result lists the ones it changed. Undo returns every screenshot of the action ' +
    'to changes found; for an action this server made since it started, it names those that had a decision before. ignore_group and ignore_change make an AI ignore rule, which leaves matching ' +
    'changes out of the AI summary of later builds; it is not an ignore region and does not change how screenshots ' +
    'are compared or their status. undo takes back an approve, reject or ignore by its action_id. delete_rule ' +
    'deletes a rule, and list_rules lists the project\'s rules without changing anything. Each action takes exactly ' +
    'its own id: group_id (ai.group_id of a group in smartui_get_review_next), change_id (from smartui_get_ai_diff), ' +
    'action_id (from an action\'s result) or rule_id (from list_rules); generate and list_rules take none.',
  input: actionInput,
  hints: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  write: { describe: describeAction },
  async run(input, { api, actions }, plan) {
    const id = idFor(input);
    switch (input.action) {
      case 'generate': {
        const result = await actions.aiBuildSummary(input.project_id, input.build_id, true);
        return buildOutput({ ...result, hidden: [], rules: [] });
      }
      case 'approve_group':
      case 'reject_group':
      case 'ignore_group': {
        const decision = input.action === 'approve_group' ? 'approve' : input.action === 'reject_group' ? 'reject' : 'ignore';
        // Checked here as well as in the question: with writes set to auto there is no question.
        const { group, overturned, decided } =
          decision === 'ignore'
            ? { ...(await actions.aiGroup(input.project_id, input.build_id, id)), overturned: [] as Screenshot[], decided: [] as Screenshot[] }
            : await groupDecision(actions, input, id, decision);
        // The user agreed to overturn the screenshots the question named; one decided since then was not in it.
        const agreed = (plan as { overturnedIds?: string[] } | undefined)?.overturnedIds;
        const unnamed = agreed ? overturned.filter((s) => !agreed.includes(s.id)) : [];
        if (unnamed.length > 0) {
          throw new InvalidInputError(
            `Since the question was asked, ${unnamed.length} more screenshot(s) of group ${quoted(group.title)} were decided: ${decidedList(unnamed)}. They were not in what the user agreed to, so nothing was changed.`,
            'Call again without confirmation_id, so the user is asked with the screenshots as they are now.',
          );
        }
        const done = await api.aiGroupAction({ projectId: input.project_id, buildId: input.build_id, groupId: id, action: decision });
        actions.rememberDecidedBefore(done.actionId, decided);
        const did = decision === 'ignore' ? `Made an AI ignore rule from group ${quoted(group.title)}` : `${decision === 'approve' ? 'Approved' : 'Rejected'} the ${done.screenshotIds.length} screenshot(s) of group ${quoted(group.title)}`;
        const overturnedNote = overturned.length > 0 ? `, including ${overturned.length} that had another decision before (${decidedList(overturned)})` : '';
        return {
          summary: `${did}${overturnedNote}${done.finished ? '' : '; SmartUI is still applying it, so read the build again in a minute'}. To take it back: action undo with action_id ${done.actionId}.`,
          data: {
            action: input.action,
            action_id: done.actionId,
            group_id: id,
            screenshot_ids: done.screenshotIds,
            ...(overturned.length > 0 ? { overturned: overturned.map(presentDecided) } : {}),
            ...(done.ruleId ? { rule_id: done.ruleId, note: RULE_IS_NOT_A_REGION } : {}),
            ...(done.finished ? {} : { still_applying: true }),
          },
        };
      }
      case 'ignore_change': {
        const rule = await api.aiIgnoreChange(input.project_id, input.build_id, id);
        return {
          summary: `Made an AI ignore rule from change ${id} (${quoted(rule.title)}). To take it back: action undo with action_id ${rule.actionId ?? ''}.`,
          data: { action: input.action, action_id: rule.actionId, rule_id: rule.ruleId, change_id: id, note: RULE_IS_NOT_A_REGION },
        };
      }
      case 'undo': {
        const result = await api.aiUndoAction(input.project_id, id);
        const back = result.reverted.length + result.skipped.length > 0 ? ` ${result.reverted.length} screenshot(s) went back to changes found; ${result.skipped.length} were left because someone changed them since.` : '';
        // SmartUI returns every screenshot to changes found, so one that had a decision before the group action has lost it.
        const reverted = new Set(result.reverted);
        const lost = actions.decidedBeforeAction(id).filter((s) => reverted.has(s.id));
        const lostNote =
          lost.length > 0
            ? ` ${lost.length} of them had a decision before the group action (${decidedList(lost)}) and are now changes found, not that decision; decide them again with smartui_set_screenshot_status if it still holds.`
            : '';
        return {
          summary: `Undid action ${id}.${back}${lostNote}`,
          data: { action: input.action, action_id: id, reverted_screenshot_ids: result.reverted, left_as_they_are: result.skipped, ...(lost.length > 0 ? { decided_before_action: lost.map(presentDecided) } : {}) },
        };
      }
      case 'list_rules': {
        const rules = await api.listAIIgnoreRules(input.project_id);
        return {
          summary: rules.length > 0 ? `${rules.length} AI ignore rule(s) on this project.` : 'This project has no AI ignore rules.',
          data: { action: input.action, ignore_rule_count: rules.length, ignore_rules: [], ...rulesPart({ rules }) },
        };
      }
      case 'delete_rule': {
        const result = await api.deleteAIIgnoreRule(input.project_id, id, input.build_id);
        return {
          summary: `Deleted AI ignore rule ${id}. ${result.unhidden} change(s) it hid in this build show again.`,
          data: { action: input.action, rule_id: id, changes_shown_again: result.unhidden },
        };
      }
    }
  },
});
