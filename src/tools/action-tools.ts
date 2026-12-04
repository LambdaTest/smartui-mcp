import { z } from 'zod/v4';
import { REGION_ID_PATTERN, REGION_TYPES, type Region, type RegionType } from '../domain/regions.js';
import { InvalidInputError } from '../errors.js';
import { cleanString } from '../mcp/results.js';
import { defineTool, READ_ONLY, type ToolHints } from '../mcp/tool.js';
import type { ActionsService, AIBuildSummaryResult, Decision, ScreenshotAfter, StatusChangeResult } from '../services/actions-service.js';
import { requireFound } from '../smartui/smartui-api.js';
import { areaIds, buildId, projectId, screenshotId } from './inputs.js';
import { presentProject, presentScreenshot, variantLabel } from './present.js';
import type { Screenshot } from '../domain/types.js';
import type { ToolContext } from '../mcp/tool.js';

const WRITE: ToolHints = { readOnly: false, destructive: false, idempotent: true, openWorld: false };

const screenshotIds = z
  .array(screenshotId)
  .min(1)
  .max(500)
  .optional()
  .describe('Screenshot ids to change, from smartui_list_screenshots; leave out and set whole_build to change every open screenshot');
const documentName = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .optional()
  .describe('Name of an uploaded PDF, to change every page of it that still waits for a decision');
const wholeBuild = z
  .boolean()
  .optional()
  .describe('true to change every screenshot in the build that still waits for a decision, instead of screenshot_ids');

function presentStatusChange(result: StatusChangeResult) {
  return {
    changed: result.changed.map(presentScreenshot),
    unchanged: result.unchanged.map(presentScreenshot),
    not_found: result.notFound,
    ...(result.alreadyDone.length ? { already_in_that_status: result.alreadyDone.map(presentScreenshot) } : {}),
    ...(result.decidedOtherwise.length ? { left_as_decided: result.decidedOtherwise.map(presentScreenshot) } : {}),
    ...(result.incomplete ? { incomplete: result.incomplete } : {}),
  };
}

function statusSummary(verb: string, result: StatusChangeResult): string {
  const parts = [`${verb} ${result.changed.length} screenshot(s).`];
  if (result.unchanged.length) parts.push(`${result.unchanged.length} did not change; check their status.`);
  if (result.notFound.length) parts.push(`${result.notFound.length} id(s) are not in this build.`);
  if (result.alreadyDone.length) parts.push(`${result.alreadyDone.length} were already in that status.`);
  if (result.decidedOtherwise.length) parts.push(`${result.decidedOtherwise.length} already had another decision and were left as they are; pass include_decided: true to change them.`);
  if (result.incomplete) parts.push(`Do not repeat this call as it is. ${result.incomplete}`);
  return parts.join(' ');
}

const MAX_NAMED = 6;
const MAX_NAME_CHARS = 60;

// A name inside a question the user reads. Names come from whoever ran the build, so one cannot be allowed to
// look like part of the question: it is kept on one line, cut short, and cannot close its own quotes.
function quoted(name: string): string {
  const flat = cleanString(name).replace(/\s+/g, ' ').replace(/"/g, "'").trim();
  return `"${flat.length > MAX_NAME_CHARS ? `${flat.slice(0, MAX_NAME_CHARS)}…` : flat}"`;
}

const named = (screenshot: Screenshot) => `${quoted(screenshot.name)} (${variantLabel(screenshot)})`;

function listed(screenshots: readonly Screenshot[]): string {
  const more = screenshots.length > MAX_NAMED ? ` and ${screenshots.length - MAX_NAMED} more` : '';
  return `${screenshots.slice(0, MAX_NAMED).map(named).join(', ')}${more}`;
}

async function screenshotOf(input: { project_id: string; build_id: string; screenshot_id: string }, { evidence }: ToolContext): Promise<string> {
  return named(await evidence.findScreenshot({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }));
}

const STATUS_ACTION: Record<Decision, { verb: string; effect: string }> = {
  approve: { verb: 'Approve', effect: 'Their changes are accepted.' },
  reject: { verb: 'Reject', effect: 'Their changes are marked as bugs.' },
  'approve-move': { verb: 'Approve and move to the baseline', effect: 'This replaces their baseline images, and later builds compare against them.' },
};

const DECISIONS = ['approve', 'reject', 'approve_and_move'] as const;
const DECISION: Record<(typeof DECISIONS)[number], { decision: Decision; done: string }> = {
  approve: { decision: 'approve', done: 'Approved' },
  reject: { decision: 'reject', done: 'Rejected' },
  approve_and_move: { decision: 'approve-move', done: 'Approved and moved' },
};

export const setScreenshotStatus = defineTool({
  name: 'smartui_set_screenshot_status',
  title: 'Approve, reject or move screenshots to the baseline',
  description:
    'Decide screenshots of a build. decision approve accepts their changes; reject marks them as bugs; approve_and_move ' +
    'approves them and copies them into the baseline build, replacing the baseline images, so later builds compare ' +
    'against them. Give screenshot_ids, document for every open page of one PDF, or whole_build: true for every ' +
    'screenshot still waiting for a decision. A named screenshot that already has another decision is left alone ' +
    'unless include_decided is true. Refused while the build is still running. The new status is read back, and ' +
    'ids that did not change are reported.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      decision: z.enum(DECISIONS).describe('approve, reject, or approve_and_move (approve and replace the baseline images)'),
      screenshot_ids: screenshotIds,
      document: documentName,
      whole_build: wholeBuild,
      include_decided: z
        .boolean()
        .optional()
        .describe('With screenshot_ids: true to also change screenshots that already have another decision, such as rejected to approved. They are left alone otherwise'),
    })
    .strict(),
  // Labelled by its strongest effect: approve_and_move replaces baseline images.
  hints: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
  write: {
    // The question leads with what will happen and how many, in this package's words; names follow, quoted.
    async describe(input, { actions }) {
      const { decision } = DECISION[input.decision];
      const plan = await actions.statusTargets(input.project_id, input.build_id, decision, targetsOf(input));
      const { verb: action, effect } = STATUS_ACTION[decision];
      const scope = input.whole_build ? 'every screenshot still waiting for a decision' : input.document ? `every open page of ${quoted(input.document)}` : 'the screenshots named';
      const flipped = plan.screenshots.filter((s) => s.status === 'approved' || s.status === 'rejected' || s.status === 'moved');
      const notes = [
        flipped.length ? `${flipped.length} of them already had another decision, which this changes.` : '',
        plan.decidedOtherwise.length ? `${plan.decidedOtherwise.length} named screenshot(s) already have another decision and are left as they are.` : '',
        plan.alreadyDone.length ? `${plan.alreadyDone.length} are already in that status.` : '',
        plan.notFound.length ? `${plan.notFound.length} id(s) are not in this build and are skipped.` : '',
      ].filter(Boolean);
      return {
        action: `${action} ${plan.screenshots.length} screenshot(s) (${scope}). ${effect} ${notes.join(' ')}${notes.length ? ' ' : ''}Build: ${quoted(plan.build.name || plan.build.id)}. Screenshots: ${listed(plan.screenshots) || 'none'}.`,
        plan: { screenshotIds: plan.screenshots.map((s) => s.id) },
        bulk: Boolean(input.whole_build || input.document),
      };
    },
  },
  async run(input, { actions }, plan) {
    const { decision, done } = DECISION[input.decision];
    const confirmed = (plan as { screenshotIds?: string[] } | undefined)?.screenshotIds;
    const result = await actions.changeStatus(input.project_id, input.build_id, decision, targetsOf(input), confirmed);
    return { summary: statusSummary(done, result), data: presentStatusChange(result) };
  },
});

function targetsOf(input: { screenshot_ids?: string[] | undefined; whole_build?: boolean | undefined; document?: string | undefined; include_decided?: boolean | undefined }) {
  return { screenshotIds: input.screenshot_ids, wholeBuild: input.whole_build, document: input.document, includeDecided: input.include_decided };
}


const ref = { project_id: projectId, build_id: buildId, screenshot_id: screenshotId };

function presentRegion(region: Region) {
  return { region_id: region.id, type: region.type, rect: region.rect };
}

export const getScreenshotRegions = defineTool({
  name: 'smartui_get_screenshot_regions',
  title: 'Get the regions of a screenshot',
  description:
    'List the ignore and select regions saved on a screenshot, with their region ids and rectangles in screenshot ' +
    'pixels. Use a region_id with smartui_edit_region (action remove). Read-only.',
  input: z.object(ref).strict(),
  hints: READ_ONLY,
  async run(input, { actions }) {
    const { screenshot, mapping } = await actions.regions({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id });
    return {
      summary: `${screenshot.name}: ${mapping.regions.length} region(s).`,
      data: { screenshot: presentScreenshot(screenshot), regions: mapping.regions.map(presentRegion) },
    };
  },
});

// A save that went through but whose result could not be read is not a failure to retry.
const UNVERIFIED_SAVE = 'SmartUI accepted the change, but the result could not be read back. Do not repeat this call; read smartui_get_screenshot_regions to see what is saved.';

function presentAfter(after: ScreenshotAfter) {
  return { status: after.status, mismatch_percentage: after.mismatchPercentage, comparison_settled: after.settled };
}

// The agent reports what it is told, so it is told the result of the new comparison, or that there is none yet.
function afterSentence(after: ScreenshotAfter): string {
  if (!after.settled) {
    return 'SmartUI is still comparing the screenshot again; its status is not final. Read it with smartui_list_screenshots in a minute before saying whether this worked.';
  }
  const mismatch = after.mismatchPercentage === null ? '' : ` at ${after.mismatchPercentage}% mismatch`;
  const open = after.status === 'changes_found' || after.status === 'under_review';
  return `Compared again: the screenshot is now ${after.status.replace('_', ' ')}${mismatch}${open ? ', so changes remain outside the regions' : ''}.`;
}

const pixels = (what: string, min = 0) => z.number().int().min(min).max(100_000).optional().describe(what);
const regionType = z.enum(REGION_TYPES).describe('ignore to skip changes inside the region, select to compare only inside it');
const elementId = z
  .string()
  .regex(/^\/[\w\-/[\]:.]{1,1000}$/)
  .describe('XPath of a page element, from smartui_propose_regions or smartui_get_dom_changes');

export const proposeRegions = defineTool({
  name: 'smartui_propose_regions',
  title: 'Propose regions for changes in a screenshot',
  description:
    'Propose how to stop the changes in a screenshot from being flagged again, one proposal per changed element, with ' +
    'unique selectors (id, class, CSS, XPath). method says how to apply it: anchored_region (smartui_edit_region with ' +
    'element_id; SmartUI keeps the region on that element in later builds), code_change (add the given ignoreDOM or ' +
    'selectDOM options to the snapshot call in the test code, using snippet), or pixel_region (smartui_edit_region with ' +
    'x, y, width and height, for screenshots without page structure). Nothing is applied: show the proposals to the ' +
    'user and apply only the ones they approve. Read-only.',
  input: z.object({ ...ref, region_type: regionType.default('ignore'), area_ids: areaIds }).strict(),
  hints: READ_ONLY,
  async run(input, { actions }) {
    const result = await actions.proposeRegions(
      { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id },
      input.region_type,
      input.area_ids,
    );
    const methods = [...new Set(result.proposals.map((p) => p.method))].join(', ') || 'none';
    const skipped = result.skipped.length > 0 ? ` ${result.skipped.length} skipped.` : '';
    return {
      summary: `${result.screenshot.name}: ${result.proposals.length} ${input.region_type} region proposal(s) (${methods}).${skipped} Apply only what the user approves.`,
      data: {
        screenshot: presentScreenshot(result.screenshot),
        anchoring_available: result.canAnchor,
        proposals: result.proposals.map((p) => ({
          area_id: p.areaId,
          method: p.method,
          rect: p.rect,
          element: p.element ? { element_id: p.element.elementId, tag: p.element.tag, text: p.element.text } : null,
          selectors: p.selectors,
          ...(p.options ? { snapshot_options: p.options, snippet: p.snippet } : {}),
        })),
        skipped: result.skipped.map((s) => ({ area_id: s.areaId, element_id: s.elementId, reason: s.reason })),
      },
    };
  },
});

export const editRegion = defineTool({
  name: 'smartui_edit_region',
  title: 'Add or remove a region on a screenshot',
  description:
    'action add saves an ignore region (changes inside it are not compared) or a select region (only changes inside it ' +
    'are compared): give region_type and either element_id to cover a page element (on omni projects SmartUI anchors ' +
    'the region to that element in every browser, resolution and later build) or x, y, width and height in ' +
    'current-screenshot pixels. On a PDF page, all_pages: true saves it on every page of the document. A screenshot ' +
    'holds either ignore or select regions, not both. action remove deletes one saved region by its region_id, from ' +
    'smartui_get_screenshot_regions; the other regions are kept. Either way it waits for SmartUI to compare the ' +
    'screenshot again and returns its new status in screenshot_after.',
  input: z
    .object({
      ...ref,
      action: z.enum(['add', 'remove']).describe('add a region, or remove one by region_id'),
      region_type: regionType.optional().describe('For add: ignore to skip changes inside the region, select to compare only inside it'),
      element_id: elementId.optional(),
      x: pixels('For add: left edge in pixels, with y, width and height instead of element_id'),
      y: pixels('Top edge in pixels'),
      width: pixels('Width in pixels', 1),
      height: pixels('Height in pixels', 1),
      all_pages: z.boolean().optional().describe('For add on PDF pages only: true to save the region on every page of the document'),
      region_id: z.string().regex(REGION_ID_PATTERN).optional().describe('For remove: region id, from smartui_get_screenshot_regions'),
    })
    .strict(),
  // Labelled by its strongest effect: remove deletes a saved region.
  hints: { readOnly: false, destructive: true, idempotent: false, openWorld: false },
  write: {
    async describe(input, context) {
      const where = await screenshotOf(input, context);
      if (input.action === 'remove') {
        const regionId = requireRegionId(input);
        const { everywhere } = await context.actions.reachOfRegion({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, regionId);
        const reach = everywhere ? ' It was saved for every browser, viewport or page of this screenshot, and is removed from all of them.' : '';
        return `Remove region ${regionId} from ${where}.${reach} What it covered is compared again.`;
      }
      const { type, target: place } = requireAddInput(input);
      await context.actions.checkAdd({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, place, type, { allPages: input.all_pages });
      const target = input.element_id ? `over the element ${input.element_id}` : `at x ${input.x}, y ${input.y}, ${input.width}x${input.height} pixels`;
      const reach = input.all_pages ? ' It is saved on every page of the document.' : input.element_id ? ' SmartUI may also apply it to the other browsers and viewports of this screenshot.' : '';
      const effect = type === 'ignore' ? 'Changes inside it are no longer compared, in this build and later ones.' : 'Only changes inside it are compared, in this build and later ones.';
      const share = type === 'select' ? await comparedShare(input, context) : '';
      return `Add ${type === 'ignore' ? 'an ignore' : 'a select'} region to ${where}, ${target}. ${effect}${share}${reach}`;
    },
  },
  async run(input, { actions }) {
    const at = { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id };
    if (input.action === 'remove') {
      const regionId = requireRegionId(input);
      const result = await actions.removeRegion(at, regionId);
      return {
        summary: `${result.screenshot.name}: removed ${regionId}; ${result.regions.length} region(s) left. ${result.verified ? afterSentence(result.after) : UNVERIFIED_SAVE}`,
        data: { regions: result.regions.map(presentRegion), screenshot_after: presentAfter(result.after), ...(result.verified ? {} : { saved_but_not_confirmed: true }) },
      };
    }
    const { type, target } = requireAddInput(input);
    const result = await actions.addRegion(at, target, type, { allPages: input.all_pages });
    const how = result.anchored ? ' anchored to the element' : '';
    // An anchored region lands only where SmartUI finds the element again, so "every page" may mean fewer.
    const reach = result.appliedTo ? ` SmartUI applied it to ${result.appliedTo.applied} of ${result.appliedTo.total} page(s) or variant(s).` : '';
    return {
      summary: `${result.screenshot.name}: added ${type} region ${result.added.id}${how}; ${result.regions.length} region(s) now.${reach} ${result.verified ? afterSentence(result.after) : UNVERIFIED_SAVE}`,
      data: {
        ...(result.verified ? {} : { saved_but_not_confirmed: true }),
        added: presentRegion(result.added),
        anchored: result.anchored,
        ...(result.appliedTo ? { applied_to: result.appliedTo } : {}),
        regions: result.regions.map(presentRegion),
        screenshot_after: presentAfter(result.after),
      },
    };
  },
});

// A select region turns off comparison everywhere else, so the person agreeing to it is told how much that is.
async function comparedShare(input: RegionInput & { project_id: string; build_id: string; screenshot_id: string }, { evidence, actions }: ToolContext): Promise<string> {
  const at = { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id };
  const { screenshot, mapping } = await actions.regions(at);
  const image = await evidence.imageSize(screenshot);
  const box = input.element_id ? (await evidence.currentElements(screenshot))?.find((e) => e.elementId === input.element_id)?.box : { width: input.width ?? 0, height: input.height ?? 0 };
  if (!image || !box) return '';
  const selected = mapping.regions.filter((r) => r.type === 'select').reduce((sum, r) => sum + r.rect.width * r.rect.height, box.width * box.height);
  const percent = Math.min(100, (100 * selected) / (image.width * image.height));
  if (percent < 1) return ' That leaves under 1% of the screenshot compared; changes anywhere else are no longer flagged.';
  return ` That leaves about ${Math.round(percent)}% of the screenshot compared; changes in the other ${100 - Math.round(percent)}% are no longer flagged.`;
}

interface RegionInput {
  region_type?: RegionType | undefined;
  element_id?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  region_id?: string | undefined;
}

function requireRegionId(input: RegionInput): string {
  if (!input.region_id) throw new InvalidInputError('action remove needs region_id.', 'Take it from smartui_get_screenshot_regions.');
  return input.region_id;
}

function requireAddInput(input: RegionInput): { type: RegionType; target: { elementId: string } | { rect: { x: number; y: number; width: number; height: number } } } {
  if (!input.region_type) throw new InvalidInputError('action add needs region_type: ignore or select.');
  if (input.region_id) throw new InvalidInputError('region_id is for action remove; leave it out when adding.');
  const rect = [input.x, input.y, input.width, input.height];
  const hasRect = rect.every((v) => v !== undefined);
  if (hasRect === Boolean(input.element_id) || (!hasRect && rect.some((v) => v !== undefined))) {
    throw new InvalidInputError('Give either element_id, or all of x, y, width and height.');
  }
  const target = input.element_id ? { elementId: input.element_id } : { rect: { x: input.x!, y: input.y!, width: input.width!, height: input.height! } };
  return { type: input.region_type, target };
}

function aiDiffOutput(result: Awaited<ReturnType<ActionsService['aiDiff']>>) {
  const name = result.screenshot.name;
  if (result.state !== 'ready' || !result.diff) {
    const summary =
      result.state === 'processing'
        ? `${name}: the AI diff is still running; call smartui_get_ai_diff again in a minute.`
        : `${name}: no AI diff is stored for this screenshot.`;
    return { summary, data: { screenshot: presentScreenshot(result.screenshot), state: result.state } };
  }
  const shown = result.diff.changes.filter((c) => !c.hidden);
  return {
    summary: `${name}: ${shown.length} AI-described change(s), ${shown.filter((c) => c.likelyBug).length} flagged as likely bugs.`,
    data: {
      screenshot: presentScreenshot(result.screenshot),
      state: result.state,
      mismatch_percentage: result.diff.mismatchPercentage,
      changes: shown.map((c) => ({ title: c.title, description: c.description, element_type: c.elementType, likely_bug: c.likelyBug, box: c.box })),
    },
  };
}

const aiRef = {
  project_id: projectId,
  build_id: buildId,
  screenshot_id: screenshotId.optional().describe('Screenshot id, from smartui_list_screenshots; leave out for the AI summary of the whole build'),
};

const SUMMARY_MAX_CHANGES = 40;
const SUMMARY_MAX_SCREENSHOTS = 5;
const SUMMARY_MAX_BOXES = 4;

const WHY_NO_SUMMARY: Record<string, string> = {
  '': 'this build was never analysed',
  'not-generated': 'none was made for this build',
  failed: 'the last attempt failed',
  'insufficient-credits': 'the organisation ran out of Visual AI credits',
  'credit-limit-reached': 'the organisation reached its Visual AI credit limit',
};

function aiSummaryOutput(result: AIBuildSummaryResult) {
  const name = quoted(result.build.name || result.build.id);
  const status = { status: result.status.status || 'never-analysed', ...(result.status.reason ? { reason: result.status.reason } : {}) };
  const base = { build_id: result.build.id, state: result.state, ...status };
  if (result.state === 'processing') {
    const left = result.status.pendingScreenshots;
    return {
      summary: `Build ${name}: the AI summary is still being made${left > 0 ? `, ${left} screenshot(s) to go` : ''}. Read it with smartui_get_ai_diff (no screenshot_id) in a minute.`,
      data: base,
    };
  }
  if (result.state === 'none' || !result.summary) {
    const why = WHY_NO_SUMMARY[result.status.status] ?? `its status is ${result.status.status}`;
    return {
      summary: `Build ${name} has no AI summary: ${why}. smartui_run_ai_diff without screenshot_id makes one; it spends AI credits and asks the user first.`,
      data: base,
    };
  }
  const { summary } = result;
  let room = SUMMARY_MAX_CHANGES;
  let total = 0;
  const categories: Record<string, unknown[]> = {};
  for (const [category, changes] of Object.entries(summary.categories)) {
    total += changes.length;
    const kept = changes.slice(0, Math.max(0, room));
    room -= kept.length;
    if (kept.length === 0) continue;
    categories[category] = kept.map((change) => ({
      group_id: change.groupId,
      title: change.title,
      ...(change.description && change.description !== change.title ? { description: change.description } : {}),
      change_type: change.changeType,
      element_type: change.elementType,
      likely_bug: change.likelyBug,
      ...(change.bugSignals.length > 0 ? { bug_signals: change.bugSignals } : {}),
      ...(change.action ? { decided_in_dashboard: change.action } : {}),
      screenshot_count: change.screenshotCount,
      screenshots: change.screenshots.slice(0, SUMMARY_MAX_SCREENSHOTS).map((shot) => ({
        screenshot_id: shot.id,
        name: shot.name,
        browser: shot.browser,
        viewport: shot.viewport,
        boxes: shot.boxes.slice(0, SUMMARY_MAX_BOXES),
        ...(shot.boxes.length > SUMMARY_MAX_BOXES ? { more_boxes: shot.boxes.length - SUMMARY_MAX_BOXES } : {}),
      })),
    }));
  }
  const bugs = Object.values(summary.categories).flat().filter((change) => change.likelyBug).length;
  const risk = summary.riskBand ? `risk ${summary.riskBand}${summary.riskScore === null ? '' : ` (${summary.riskScore} of 100)`}` : 'risk not scored';
  return {
    summary: `Build ${name}: ${risk}. ${total} group(s) of changes on ${summary.classifiedScreenshots ?? '?'} screenshot(s), ${bugs} flagged as likely bugs. Written by SmartUI Visual AI: a guide to where to look, not a verdict.`,
    data: {
      ...base,
      summary: summary.text,
      risk_score: summary.riskScore,
      risk_band: summary.riskBand,
      screenshots_analysed: summary.classifiedScreenshots,
      screenshots_with_likely_bugs: summary.likelyBugScreenshots,
      hidden_changes: summary.hiddenChanges,
      credits_used: summary.creditsUsed,
      changes_by_category: categories,
      ...(total > SUMMARY_MAX_CHANGES ? { more_changes: total - SUMMARY_MAX_CHANGES } : {}),
    },
  };
}

export const getAIDiff = defineTool({
  name: 'smartui_get_ai_diff',
  title: 'Get the stored AI diff of a screenshot, or the AI summary of a build',
  description:
    'Read what SmartUI Visual AI has already written. It never starts anything and spends no credits. With ' +
    'screenshot_id: the description of that screenshot\'s changes, with a title, description and box per change. ' +
    'Without screenshot_id: the AI summary of the whole build, with a written overview, a risk score, and the ' +
    'changes grouped across screenshots by category (content, elements, layout, colour, typography), each with ' +
    'the screenshots it is on and whether it looks like a bug. A quick first look at a build; it does not replace ' +
    'checking the changes. Read-only.',
  input: z.object(aiRef).strict(),
  hints: READ_ONLY,
  async run(input, { actions }) {
    if (!input.screenshot_id) return aiSummaryOutput(await actions.aiBuildSummary(input.project_id, input.build_id, false));
    return aiDiffOutput(await actions.aiDiff({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, false));
  },
});

export const runAIDiff = defineTool({
  name: 'smartui_run_ai_diff',
  title: 'Run the AI diff of a screenshot, or generate the AI summary of a build',
  description:
    'Ask SmartUI Visual AI for a result that is not stored yet: with screenshot_id, the description of that ' +
    'screenshot\'s changes; without it, the AI summary of the whole build. A stored result is returned as is; ' +
    'otherwise this spends AI credits from the organisation, so try smartui_get_ai_diff first. Waits up to 40 ' +
    'seconds for the result; if it is still running then, it says so and smartui_get_ai_diff reads it later.',
  input: z.object(aiRef).strict(),
  hints: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  write: {
    async describe(input, context) {
      const spends = 'This spends AI credits from the organisation unless a result is already stored.';
      if (input.screenshot_id) return `Run SmartUI Visual AI on ${await screenshotOf({ ...input, screenshot_id: input.screenshot_id }, context)}. ${spends}`;
      const build = requireFound(await context.api.getBuild(input.project_id, input.build_id), `Build ${input.build_id} was not found in project ${input.project_id}.`);
      // Nothing is started or spent when a summary is stored or already being made, so there is nothing to agree to.
      const status = await context.api.getAISummaryStatus(input.project_id, input.build_id);
      if (status.stored || status.status === 'inprogress') return null;
      return `Generate the SmartUI Visual AI summary of build ${quoted(build.name || build.id)}, which analyses every changed screenshot in it. ${spends}`;
    },
  },
  async run(input, { actions }) {
    if (!input.screenshot_id) return aiSummaryOutput(await actions.aiBuildSummary(input.project_id, input.build_id, true));
    return aiDiffOutput(await actions.aiDiff({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, true));
  },
});

export const createProject = defineTool({
  name: 'smartui_create_project',
  title: 'Create a SmartUI project',
  description:
    'Create a SmartUI project for web or app screenshots. Returns the project id. Organisations on unified projects ' +
    'get an omni project, which takes both. Not needed before a first run: the SmartUI CLI creates the project from ' +
    'PROJECT_NAME with LT_USERNAME and LT_ACCESS_KEY. No project token is returned.',
  input: z
    .object({
      name: z.string().trim().min(1).max(100).describe('Project name'),
      category: z.enum(['web', 'app']).describe('web for browser screenshots, app for mobile app screenshots'),
    })
    .strict(),
  hints: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
  write: {
    async describe(input) {
      return `Create a SmartUI ${input.category} project named "${input.name}".`;
    },
  },
  async run(input, { api }) {
    const project = await api.createProject({ name: input.name, category: input.category });
    return {
      summary: `Created project ${project.name} (${project.id}).`,
      data: { project: { project_id: project.id, name: project.name, category: project.category, platform: project.platform } },
    };
  },
});
