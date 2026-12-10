import { z } from 'zod/v4';
import { REGION_ID_PATTERN, REGION_TYPE_NAMES, SMART_IGNORE_ONLY_TYPES, type Region, type RegionType } from '../domain/regions.js';
import { InvalidInputError } from '../errors.js';
import { cleanString } from '../mcp/results.js';
import { defineTool, READ_ONLY, type ToolHints } from '../mcp/tool.js';
import type { ActionsService, Decision, ScreenshotAfter, StatusChangeResult } from '../services/actions-service.js';
import { BASELINE_STRATEGIES } from '../smartui/smartui-api.js';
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
  .describe(
    'true to change every screenshot in the build that still waits for a decision, instead of screenshot_ids. With approve_and_move it also moves screenshots that are approved but not yet in the baseline',
  );

function presentStatusChange(result: StatusChangeResult) {
  return {
    changed: result.changed.map(presentScreenshot),
    unchanged: result.unchanged.map(presentScreenshot),
    not_found: result.notFound,
    ...(result.alreadyDone.length ? { already_in_that_status: result.alreadyDone.map(presentScreenshot) } : {}),
    ...(result.decidedOtherwise.length ? { left_as_decided: result.decidedOtherwise.map(presentScreenshot) } : {}),
    ...(result.approvedBefore.length ? { already_approved_only_moved: result.approvedBefore.map((s) => s.id) } : {}),
    ...(result.incomplete ? { incomplete: result.incomplete } : {}),
    ...(nothingWaiting(result) ? { nothing_waiting: { screenshots: result.inScope!.length, by_status: statusCounts(result.inScope!) } } : {}),
  };
}

// A whole-build or whole-document decision that found no screenshot waiting for one: nothing was sent.
const nothingWaiting = (result: StatusChangeResult) => result.inScope !== null && result.changed.length + result.unchanged.length === 0 && !result.incomplete;

// The statuses there are, most frequent first, leaving out those with none.
function statusCounts(screenshots: readonly Screenshot[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const screenshot of screenshots) counts.set(screenshot.status, (counts.get(screenshot.status) ?? 0) + 1);
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]));
}

function statusSummary(verb: string, result: StatusChangeResult): string {
  if (nothingWaiting(result)) {
    const by = Object.entries(statusCounts(result.inScope!)).map(([status, count]) => `${count} ${status.replace('_', ' ')}`).join(', ');
    return result.inScope!.length === 0 ? 'There are no screenshots here, so nothing was changed.' : `No screenshot is waiting for a decision, so nothing was changed: ${by}.`;
  }
  const parts = [`${verb} ${result.changed.length} screenshot(s).`];
  if (result.unchanged.length) parts.push(`${result.unchanged.length} did not change; check their status.`);
  if (result.notFound.length) parts.push(`${result.notFound.length} id(s) are not in this build.`);
  if (result.approvedBefore.length) parts.push(`${result.approvedBefore.length} of them were already approved and were only moved to the baseline.`);
  if (result.alreadyDone.length) parts.push(`${result.alreadyDone.length} were already in that status.`);
  if (result.decidedOtherwise.length) parts.push(`${result.decidedOtherwise.length} already had another decision and were left as they are; pass include_decided: true to change them.`);
  if (result.incomplete) parts.push(`Do not repeat this call as it is. ${result.incomplete}`);
  return parts.join(' ');
}

const MAX_NAMED = 6;
const MAX_NAME_CHARS = 60;

// A name inside a question the user reads. Names come from whoever ran the build, so one cannot be allowed to
// look like part of the question: it is kept on one line, cut short, and cannot close its own quotes.
export function quoted(name: string): string {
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
    'screenshot still waiting for a decision (with approve_and_move, also every approved one not yet in the baseline; ' +
    'the result says how many were already approved). A named screenshot that already has another decision is left alone ' +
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
      // With no screenshot to change there is nothing to agree to; the result says why there is none.
      if (plan.screenshots.length === 0) return null;
      const { verb: action, effect } = STATUS_ACTION[decision];
      const moving = decision === 'approve-move';
      const waiting = moving ? 'every screenshot still waiting for a decision, and every approved one not yet in the baseline' : 'every screenshot still waiting for a decision';
      const scope = input.whole_build ? waiting : input.document ? `every open page of ${quoted(input.document)}` : 'the screenshots named';
      // For approve_and_move an approved screenshot keeps its decision and is only moved, so it is said separately.
      const onlyMoved = moving ? plan.screenshots.filter((s) => s.status === 'approved') : [];
      const flipped = plan.screenshots.filter((s) => (s.status === 'approved' && !moving) || s.status === 'rejected' || s.status === 'moved');
      const notes = [
        onlyMoved.length ? `${onlyMoved.length} of them are already approved and are only moved to the baseline.` : '',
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

// The tool's names for SmartUI's region types.
const TYPE_NAMES = REGION_TYPE_NAMES;
const fromTypeName = (name: string): RegionType => (Object.entries(TYPE_NAMES).find(([, n]) => n === name)?.[0] ?? name) as RegionType;
// What each region type does to changes inside it, for questions and results.
const TYPE_EFFECT: Record<RegionType, string> = {
  ignore: 'Changes inside it are no longer compared, in this build and later ones.',
  select: 'Only changes inside it are compared, in this build and later ones.',
  ignoreColors:
    'Inside it SmartUI compares a black-and-white version of the page, so changes that keep the same light and dark pattern (most colour changes) are no longer flagged; a change from light to dark still is, and so is any change that alters that pattern.',
  layout: 'Inside it only the structure is compared (elements added, removed or moved), not their content.',
  floating: 'The content inside it may move within it without being flagged; other changes still are.',
};
// Said whenever such a region is added to a build that is compared strictly.
const STRICT_NOTE =
  ' This build is compared pixel by pixel (strict), where SmartUI applies only ignore and select regions: the region is saved, but it changes nothing in this comparison. It takes effect in builds compared with Smart Ignore.';
const ARTICLE: Record<RegionType, string> = { ignore: 'an ignore', select: 'a select', ignoreColors: 'an ignore-colours', layout: 'a layout', floating: 'a floating' };

function presentRegion(region: Region) {
  return { region_id: region.id, type: TYPE_NAMES[region.type], rect: region.rect, ...(region.floating && region.floating.length > 0 ? { floating_content: region.floating } : {}) };
}

export const getScreenshotRegions = defineTool({
  name: 'smartui_get_screenshot_regions',
  title: 'Get the regions of a screenshot',
  description:
    'List the regions saved on a screenshot, with their region ids, type (ignore, select, ignore_colors, layout or ' +
    'floating, with floating_content) and rectangles in screenshot pixels. Use a region_id with smartui_edit_region ' +
    '(action remove). Read-only.',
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
const regionType = z
  .enum(['ignore', 'select', 'ignore_colors', 'layout', 'floating'])
  .describe('ignore skips changes inside the region; select compares only inside it; ignore_colors skips changes that keep the same light and dark pattern; layout compares only structure inside it (screenshots taken with their page structure); floating lets the content move within float_by pixels. ignore_colors, layout and floating take effect only in Smart Ignore comparisons');
const proposalType = z.enum(['ignore', 'select', 'ignore_colors']).describe('ignore to skip changes, select to compare only there, ignore_colors to skip colour-only changes');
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
  input: z
    .object({
      ...ref,
      region_type: proposalType.default('ignore'),
      area_ids: areaIds,
      element_ids: z.array(elementId).min(1).max(50).optional().describe('Propose only for these elements, as smartui_finish_review names them in propose_regions_for; left out, for every changed element in the areas'),
    })
    .strict(),
  hints: READ_ONLY,
  async run(input, { actions, evidence }) {
    const type = fromTypeName(input.region_type);
    const result = await actions.proposeRegions(
      { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id },
      type,
      input.area_ids,
      input.element_ids,
    );
    const methods = [...new Set(result.proposals.map((p) => p.method))].join(', ') || 'none';
    const skipped = result.skipped.length > 0 ? ` ${result.skipped.length} skipped.` : '';
    const strict = SMART_IGNORE_ONLY_TYPES.includes(type) && (await evidence.diffSource(result.screenshot)) !== 'smart_ignore';
    return {
      summary: `${result.screenshot.name}: ${result.proposals.length} ${input.region_type} region proposal(s) (${methods}).${skipped}${strict ? STRICT_NOTE : ''} Apply only what the user approves.`,
      data: {
        ...(strict ? { takes_effect_in_this_build: false } : {}),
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
    'action add saves a region of one of SmartUI\'s types: ignore (changes inside are not compared), select (only ' +
    'changes inside are compared), ignore_colors (changes that keep the same light and dark pattern, such as most ' +
    'colour changes, are not flagged), layout (only structure is compared inside; for screenshots taken with their page structure, such as web and PDF), or floating (the ' +
    'content may move by up to float_by pixels without being flagged; give the content as element_id or rectangle). ' +
    'SmartUI applies ignore_colors, layout and floating only in Smart Ignore comparisons; on a strict build they are ' +
    'saved but change nothing there. Give region_type and either ' +
    'element_id to cover a page element (on omni projects SmartUI anchors ' +
    'the region to that element in every browser, resolution and later build) or x, y, width and height in ' +
    'current-screenshot pixels. On a PDF page, all_pages: true saves it on every page of the document. On a web or ' +
    'app screenshot, all_browsers: true also saves a pixel region on the same screenshot of every other browser at ' +
    'this viewport, at the same position. A screenshot ' +
    'holds either ignore or select regions, not both; the other types sit beside either. action remove deletes one ' +
    'saved region by its region_id, from ' +
    'smartui_get_screenshot_regions; the other regions are kept. Either way it waits for SmartUI to compare the ' +
    'screenshot again and returns its new status in screenshot_after.',
  input: z
    .object({
      ...ref,
      action: z.enum(['add', 'remove']).describe('add a region, or remove one by region_id'),
      region_type: regionType.optional(),
      float_by: z.number().int().min(1).max(500).optional().describe('For a floating region: how far, in pixels, the content may move in any direction'),
      element_id: elementId.optional(),
      x: pixels('For add: left edge in pixels, with y, width and height instead of element_id'),
      y: pixels('Top edge in pixels'),
      width: pixels('Width in pixels', 1),
      height: pixels('Height in pixels', 1),
      all_pages: z.boolean().optional().describe('For add on PDF pages only: true to save the region on every page of the document'),
      all_browsers: z.boolean().optional().describe('For add on web or app screenshots: true to also save the region on every other browser at this viewport'),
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
        const { everywhere, sameViewportOnly, resolution } = await context.actions.reachOfRegion({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, regionId);
        const reach = sameViewportOnly
          ? ` It was saved for every browser at ${resolution}, and is removed from all of them.`
          : everywhere
            ? ' It was saved for every browser, viewport or page of this screenshot, and is removed from all of them.'
            : '';
        return `Remove region ${regionId} from ${where}.${reach} What it covered is compared again.`;
      }
      const { type, target: place } = requireAddInput(input);
      const check = await context.actions.checkAdd({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, place, type, { allPages: input.all_pages, allBrowsers: input.all_browsers, floatBy: input.float_by });
      const target = input.element_id ? `over the element ${input.element_id}` : `at x ${input.x}, y ${input.y}, ${input.width}x${input.height} pixels`;
      const reach = input.all_pages
        ? ' It is saved on every page of the document.'
        : check.otherBrowsers.length > 0
          ? ` It is also saved, at the same position, on ${check.otherBrowsers.join(', ')} at ${check.resolution}.${check.skipped.length > 0 ? ` Not on ${check.skipped.map((b) => `${b.browser} (${b.reason})`).join(', ')}.` : ''}`
          : check.anchored
            ? ' SmartUI also applies it to the other browsers and viewports of this screenshot, where it finds the element.'
            : '';
      const content = type === 'floating' ? `, with the content allowed to move up to ${input.float_by} pixels in any direction` : '';
      const share = type === 'select' ? await comparedShare(input, context) : '';
      const action = `Add ${ARTICLE[type]} region to ${where}, ${target}${content}. ${TYPE_EFFECT[type]}${share}${check.strictBuild ? STRICT_NOTE : ''}${reach}`;
      return input.all_browsers ? { action, plan: { otherScreenshotIds: check.otherScreenshotIds } } : action;
    },
  },
  async run(input, { actions }, plan) {
    const at = { projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id };
    if (input.action === 'remove') {
      const regionId = requireRegionId(input);
      const result = await actions.removeRegion(at, regionId);
      const left = result.leftOn.length > 0 ? ` It is still on ${result.leftOn.join(', ')}; remove it there too.` : '';
      const code = result.coveredByCode ? ' A region from the test code (ignoreDOM or selectDOM) still covers the same place; change it there.' : '';
      return {
        summary: `${result.screenshot.name}: removed ${regionId}; ${result.regions.length} region(s) left.${left}${code} ${result.verified ? afterSentence(result.after) : UNVERIFIED_SAVE}`,
        data: {
          regions: result.regions.map(presentRegion),
          screenshot_after: presentAfter(result.after),
          ...(result.leftOn.length > 0 ? { still_on: result.leftOn } : {}),
          ...(result.verified ? {} : { saved_but_not_confirmed: true }),
        },
      };
    }
    const { type, target } = requireAddInput(input);
    const asked = (plan as { otherScreenshotIds?: string[] } | undefined)?.otherScreenshotIds;
    const result = await actions.addRegion(at, target, type, { allPages: input.all_pages, allBrowsers: input.all_browsers, expectedBrowsers: asked, floatBy: input.float_by });
    const how = result.anchored ? ' anchored to the element' : '';
    // An anchored region lands only where SmartUI finds the element again, so "every page" may mean fewer.
    const reach = result.appliedTo
      ? ` SmartUI applied it to ${result.appliedTo.applied} of ${result.appliedTo.total} page(s) or variant(s).`
      : [
          result.otherBrowsers.savedOn.length > 0 ? ` Also saved on ${result.otherBrowsers.savedOn.join(', ')}.` : '',
          result.otherBrowsers.notSavedOn.length > 0 ? ` Sent to ${result.otherBrowsers.notSavedOn.join(', ')}, but not there when read back.` : '',
          result.otherBrowsers.unconfirmedOn.length > 0 ? ` Sent to ${result.otherBrowsers.unconfirmedOn.join(', ')}; could not read them back.` : '',
          result.otherBrowsers.skipped.length > 0 ? ` Not sent to ${result.otherBrowsers.skipped.map((b) => `${b.browser} (${b.reason})`).join(', ')}.` : '',
        ].join('');
    return {
      summary: `${result.screenshot.name}: added ${TYPE_NAMES[type]} region ${result.added.id}${how};${result.strictBuild ? STRICT_NOTE : ''} ${result.regions.length} region(s) now.${reach} ${result.verified ? afterSentence(result.after) : UNVERIFIED_SAVE}`,
      data: {
        ...(result.verified ? {} : { saved_but_not_confirmed: true }),
        added: presentRegion(result.added),
        anchored: result.anchored,
        ...(result.strictBuild ? { takes_effect_in_this_build: false } : {}),
        ...(result.appliedTo ? { applied_to: result.appliedTo } : {}),
        ...(result.otherBrowsers.savedOn.length > 0 ? { also_saved_on: result.otherBrowsers.savedOn } : {}),
        ...(result.otherBrowsers.notSavedOn.length > 0 ? { not_saved_on: result.otherBrowsers.notSavedOn } : {}),
        ...(result.otherBrowsers.unconfirmedOn.length > 0 ? { not_confirmed_on: result.otherBrowsers.unconfirmedOn } : {}),
        ...(result.otherBrowsers.skipped.length > 0 ? { not_sent_to: result.otherBrowsers.skipped } : {}),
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
  region_type?: string | undefined;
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
  if (!input.region_type) throw new InvalidInputError('action add needs region_type: ignore, select, ignore_colors, layout or floating.');
  if (input.region_id) throw new InvalidInputError('region_id is for action remove; leave it out when adding.');
  const rect = [input.x, input.y, input.width, input.height];
  const hasRect = rect.every((v) => v !== undefined);
  if (hasRect === Boolean(input.element_id) || (!hasRect && rect.some((v) => v !== undefined))) {
    throw new InvalidInputError('Give either element_id, or all of x, y, width and height.');
  }
  const target = input.element_id ? { elementId: input.element_id } : { rect: { x: input.x!, y: input.y!, width: input.width!, height: input.height! } };
  return { type: fromTypeName(input.region_type), target };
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
      changes: shown.map((c) => ({ change_id: c.changeId, title: c.title, description: c.description, element_type: c.elementType, likely_bug: c.likelyBug, box: c.box })),
    },
  };
}

export const getAIDiff = defineTool({
  name: 'smartui_get_ai_diff',
  title: 'Get the stored AI diff of a screenshot',
  description:
    'Read the SmartUI Visual AI description of a screenshot\'s changes if one was already made, with a title, ' +
    'description, box and change_id per change. It never starts a new one and spends no credits. For the whole ' +
    'build, smartui_get_review_next gives the AI summary when one is stored. Read-only.',
  input: z.object(ref).strict(),
  hints: READ_ONLY,
  async run(input, { actions }) {
    return aiDiffOutput(await actions.aiDiff({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, false));
  },
});

export const runAIDiff = defineTool({
  name: 'smartui_run_ai_diff',
  title: 'Run the AI diff of a screenshot',
  description:
    'Ask SmartUI Visual AI to describe a screenshot\'s changes. A stored result is returned as is; otherwise this spends ' +
    'AI credits from the organisation, so try smartui_get_ai_diff first. Waits up to 40 seconds for the result; if it is ' +
    'still running then, it says so and smartui_get_ai_diff reads it later.',
  input: z.object(ref).strict(),
  hints: { readOnly: false, destructive: true, idempotent: false, openWorld: true },
  write: {
    async describe(input, context) {
      return `Run SmartUI Visual AI on ${await screenshotOf(input, context)}. This spends AI credits from the organisation unless a result is already stored.`;
    },
  },
  async run(input, { actions }) {
    return aiDiffOutput(await actions.aiDiff({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id }, true));
  },
});

export const createProject = defineTool({
  name: 'smartui_create_project',
  title: 'Create a SmartUI project',
  description:
    'Create a SmartUI project for web or app screenshots. Returns the project id, the category SmartUI gave it and ' +
    'its baseline_strategy. Organisations on unified projects get an omni project, which takes both, whatever ' +
    'category was asked for; the result says so. baseline_strategy decides what later builds are compared against ' +
    'and cannot be changed afterwards: single_baseline keeps one baseline that approved screenshots are moved into ' +
    '(omni projects only), git_branching takes the baseline from the latest build of the baseline branch. Ask the ' +
    'user which they want; left out, SmartUI uses its default for the kind of project. Not needed before a first ' +
    'run: the SmartUI CLI creates the project from PROJECT_NAME with LT_USERNAME and LT_ACCESS_KEY. No project token is returned.',
  input: z
    .object({
      name: z.string().trim().min(1).max(100).describe('Project name'),
      category: z.enum(['web', 'app']).describe('web for browser screenshots, app for mobile app screenshots'),
      baseline_strategy: z.enum(BASELINE_STRATEGIES).optional().describe('single_baseline or git_branching; it cannot be changed after the project is created'),
    })
    .strict(),
  hints: { readOnly: false, destructive: false, idempotent: false, openWorld: false },
  write: {
    async describe(input) {
      const strategy = input.baseline_strategy ? ` with the ${input.baseline_strategy} baseline strategy, which cannot be changed later` : ", with SmartUI's default baseline strategy, which cannot be changed later";
      return `Create a SmartUI ${input.category} project named "${input.name}"${strategy}.`;
    },
  },
  async run(input, { api }) {
    const project = await api.createProject({ name: input.name, category: input.category, baselineStrategy: input.baseline_strategy });
    // The create answer does not always carry the strategy, so the project is read back for it.
    const listed = project.baselineStrategy ? null : (await api.listProjects(project.name).catch(() => [])).find((p) => p.id === project.id);
    const strategy = project.baselineStrategy ?? listed?.baselineStrategy ?? null;
    const replaced = project.category && project.category !== input.category ? ` SmartUI gave it the category ${project.category}, not ${input.category}: this organisation is on unified projects, which take both web and app screenshots.` : '';
    return {
      summary: `Created project ${project.name} (${project.id}).${replaced}${strategy ? ` Baseline strategy: ${strategy}.` : ''}`,
      data: {
        project: { project_id: project.id, name: project.name, category: project.category, platform: project.platform, baseline_strategy: strategy },
        ...(replaced ? { requested_category: input.category, category_note: replaced.trim() } : {}),
      },
    };
  },
});
