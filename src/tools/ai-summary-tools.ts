import { z } from 'zod/v4';
import { ID_PATTERN } from '../constants/index.js';
import { InvalidInputError, NotFoundError } from '../errors.js';
import { defineTool, READ_ONLY, type ToolContext } from '../mcp/tool.js';
import type { AISummaryView } from '../services/actions-service.js';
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

function presentRule(rule: AIIgnoreRule) {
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

function rulesPart(view: AISummaryView) {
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
      summary: `Build ${name}: the AI summary is still being made${left > 0 ? `, ${left} screenshot(s) to go` : ''}. Read it with smartui_get_ai_summary in a minute.`,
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

export const getAISummary = defineTool({
  name: 'smartui_get_ai_summary',
  title: 'Get the AI summary of a build',
  description:
    'Read what SmartUI Visual AI wrote about a whole build: a written overview, a risk score, and the changes grouped ' +
    'across screenshots by category (content, elements, layout, colour, typography). Each group has its group_id, ' +
    'the screenshots it is on, whether it looks like a bug, and any action already taken on it. Also lists the ' +
    'changes that AI ignore rules hid in this build and the project\'s active rules. With screenshot_id it returns ' +
    'that one screenshot\'s AI changes instead, each with the change_id that smartui_ai_summary_action takes. It ' +
    'never starts an analysis and spends no credits. A first look at a build; it does not replace checking the ' +
    'changes. Read-only.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      screenshot_id: screenshotId.optional().describe('Leave out for the build. Give a screenshot id to list that screenshot\'s AI changes with their change_id'),
    })
    .strict(),
  hints: READ_ONLY,
  async run(input, { actions }) {
    if (!input.screenshot_id) return buildOutput(await actions.aiSummaryView(input.project_id, input.build_id));
    const { screenshot, changes, why } = await actions.aiScreenshotChanges({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id });
    if (!changes) {
      return { summary: `${screenshot.name}: no AI changes to list, because ${why}.`, data: { screenshot: presentScreenshot(screenshot), changes: [] } };
    }
    return {
      summary: `${screenshot.name}: ${changes.length} AI change(s), ${changes.filter((c) => c.likelyBug).length} flagged as likely bugs, ${changes.filter((c) => c.hiddenByRule || c.action).length} ignored or hidden.`,
      data: {
        screenshot: presentScreenshot(screenshot),
        changes: changes.map((c) => ({
          change_id: c.changeId,
          title: c.title,
          ...(c.description && c.description !== c.title ? { description: c.description } : {}),
          category: c.category,
          element_type: c.elementType,
          likely_bug: c.likelyBug,
          box: c.box,
          ...(c.hiddenByRule ? { hidden_by_rule: c.hiddenByRule } : {}),
          ...(c.action ? { action_taken: { action: c.action, action_id: c.actionId } } : {}),
        })),
      },
    };
  },
});

const ACTIONS = ['generate', 'approve_group', 'reject_group', 'ignore_group', 'ignore_change', 'undo', 'delete_rule'] as const;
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
};

const anId = (what: string) => z.string().regex(ID_PATTERN, `${what} must be an id returned by smartui_get_ai_summary`).optional();

const actionInput = z
  .object({
    project_id: projectId,
    build_id: buildId,
    action: z
      .enum(ACTIONS)
      .describe(
        'generate: make the summary (spends AI credits). approve_group / reject_group: approve or reject every screenshot of a group. ' +
          'ignore_group / ignore_change: make an AI ignore rule from a group or from one change. undo: take back an approve, reject or ignore by its action_id. ' +
          'delete_rule: delete an AI ignore rule by its rule_id',
      ),
    group_id: anId('group_id').describe('For approve_group, reject_group and ignore_group'),
    change_id: anId('change_id').describe('For ignore_change; from smartui_get_ai_summary with screenshot_id'),
    action_id: anId('action_id').describe('For undo; from the result of the action, or action_taken in smartui_get_ai_summary'),
    rule_id: anId('rule_id').describe('For delete_rule; from ignore_rules in smartui_get_ai_summary'),
  })
  .strict();

type ActionInput = z.infer<typeof actionInput>;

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
  if (!value) throw new InvalidInputError(`action ${input.action} needs ${needed}.`, 'Read it from smartui_get_ai_summary.');
  return value;
}

function shotsOf(group: AISummaryChange): string {
  const shown = group.screenshots.slice(0, 20).map((s) => `${quoted(s.name)} (${[s.browser, s.viewport].filter(Boolean).join(' ')})`);
  const more = group.screenshots.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

async function describeAction(input: ActionInput, context: ToolContext): Promise<string | null> {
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
      const { build, group } = await actions.aiGroup(...at, id);
      const approve = input.action === 'approve_group';
      return `${approve ? 'Approve' : 'Reject'} the ${group.screenshots.length} screenshot(s) of the AI summary group ${quoted(group.title)}. ${approve ? 'Their changes are accepted.' : 'Their changes are marked as bugs.'} A screenshot is approved or rejected as a whole, with every change on it, not only this group's. Build: ${quoted(build.name || build.id)}. Screenshots: ${shotsOf(group)}.`;
    }
    case 'ignore_group': {
      const { build, category, group } = await actions.aiGroup(...at, id);
      return `Make an AI ignore rule from the group ${quoted(group.title)} (${category}). ${RULE_IS_NOT_A_REGION} It applies to these screenshots of the project, from the next build on: ${shotsOf(group)}. Build: ${quoted(build.name || build.id)}.`;
    }
    case 'ignore_change': {
      const screenshotOfChange = id.slice(0, id.lastIndexOf(':'));
      if (!screenshotOfChange) throw new InvalidInputError(`"${id}" is not a change_id.`, 'Read change ids from smartui_get_ai_summary with screenshot_id.');
      const { screenshot, changes } = await actions.aiScreenshotChanges({ projectId: input.project_id, buildId: input.build_id, screenshotId: screenshotOfChange });
      const change = changes?.find((c) => c.changeId === id);
      if (!change) throw new NotFoundError(`The AI summary has no change ${id}.`, 'Read change ids from smartui_get_ai_summary with screenshot_id.');
      return `Make an AI ignore rule from one change, ${quoted(change.title)}, on ${quoted(screenshot.name)} (${[screenshot.browser, screenshot.viewport].filter(Boolean).join(' ')}). ${RULE_IS_NOT_A_REGION}`;
    }
    case 'undo': {
      const found = await actions.aiActionOf(...at, id);
      const what = found ? found.what : `AI summary action ${id}`;
      return `Undo ${what}. An approve or reject is taken back for the screenshots still in that state, which return to changes found; an ignore deletes its rule.`;
    }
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
    'group, as a whole screenshot each. ignore_group and ignore_change make an AI ignore rule, which leaves matching ' +
    'changes out of the AI summary of later builds; it is not an ignore region and does not change how screenshots ' +
    'are compared or their status. undo takes back an approve, reject or ignore by its action_id. delete_rule ' +
    'deletes a rule. Each action takes exactly one id: group_id, change_id, action_id or rule_id. Read the ids from ' +
    'smartui_get_ai_summary first.',
  input: actionInput,
  hints: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  write: { describe: describeAction },
  async run(input, { api, actions }) {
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
        const { group } = await actions.aiGroup(input.project_id, input.build_id, id);
        const done = await api.aiGroupAction({ projectId: input.project_id, buildId: input.build_id, groupId: id, action: decision });
        const did = decision === 'ignore' ? `Made an AI ignore rule from group ${quoted(group.title)}` : `${decision === 'approve' ? 'Approved' : 'Rejected'} the ${done.screenshotIds.length} screenshot(s) of group ${quoted(group.title)}`;
        return {
          summary: `${did}${done.finished ? '' : '; SmartUI is still applying it, so read the build again in a minute'}. To take it back: action undo with action_id ${done.actionId}.`,
          data: {
            action: input.action,
            action_id: done.actionId,
            group_id: id,
            screenshot_ids: done.screenshotIds,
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
        return { summary: `Undid action ${id}.${back}`, data: { action: input.action, action_id: id, reverted_screenshot_ids: result.reverted, left_as_they_are: result.skipped } };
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
