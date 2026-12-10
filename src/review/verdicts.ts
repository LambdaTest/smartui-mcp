import { DRIFT_LIMIT_PX } from '../domain/classify.js';
import type { Box } from '../domain/types.js';
import { InvalidInputError } from '../errors.js';
import type { ElementHistoryRead, Finding, ReviewFile, ReviewGroup, ReviewMember, Verdict } from './model.js';

export interface FindingInput {
  verdict: Verdict;
  description: string;
  reason?: string | undefined;
  region?: Box | undefined;
}

const MIN_REASON_CHARS = 10;
const MAX_IDS_IN_HINT = 10;

// The screenshots whose evidence stands for a group. A group the review made itself is one change, the same on every
// member, so its first member stands for all. A group from the AI summary can gather different changes on different
// pages under one title, so one member of each screenshot name has to be looked at.
export function representatives(group: ReviewGroup): ReviewMember[] {
  if (group.kind !== 'ai_change') return group.members.slice(0, 1);
  const byName = new Map<string, ReviewMember>();
  for (const member of group.members) if (!byName.has(member.screenshotName)) byName.set(member.screenshotName, member);
  return [...byName.values()];
}

// The next evidence a group still needs before it can be judged, or null when all of it was fetched.
export function missingEvidence(file: ReviewFile, group: ReviewGroup): { screenshotId: string; areaIds: string[] } | null {
  for (const member of representatives(group)) {
    const seen = new Set(file.evidence[member.screenshotId] ?? []);
    const missing = member.areaIds.filter((id) => !seen.has(id));
    if (missing.length > 0) return { screenshotId: member.screenshotId, areaIds: missing };
  }
  return null;
}

// The rules a finding must meet before it is recorded; each one names how to fix the input.
export function checkFinding(file: ReviewFile, group: ReviewGroup, input: FindingInput): void {
  const missing = missingEvidence(file, group);
  if (missing) {
    throw new InvalidInputError(
      `No evidence has been fetched for ${missing.areaIds.join(', ')} of screenshot ${missing.screenshotId}.`,
      `Call smartui_get_change_evidence with screenshot_id ${missing.screenshotId} and area_ids ${JSON.stringify(missing.areaIds)} first.`,
    );
  }
  if (input.verdict === 'expected' && (input.reason ?? '').trim().length < MIN_REASON_CHARS) {
    throw new InvalidInputError(
      'An expected change needs a reason that cites its source.',
      'Give the pull request, ticket, commit or the user\'s own words in reason; otherwise use bug or leave the group for a person.',
    );
  }
  if (input.verdict === 'dynamic' && group.largestMovePx > DRIFT_LIMIT_PX) {
    throw new InvalidInputError(
      `Content that moved ${group.largestMovePx}px is a layout change, not dynamic content.`,
      'Use bug, or expected with a cited reason.',
    );
  }
  // Elements pushed by another change are that change's effect. They vary from run to run only if it does.
  if (input.verdict === 'dynamic' && group.largestPushPx > DRIFT_LIMIT_PX) {
    const causeGroups = file.groups.filter((g) => g !== group && g.elements.some((element) => group.causes.includes(element)));
    const causeIsDynamic = group.causes.length > 0 && group.causes.every((cause) => file.groups.some((g) => g.elements.includes(cause) && g.finding?.verdict === 'dynamic'));
    if (!causeIsDynamic) {
      const which = causeGroups.length > 0 ? ` (${causeGroups.map((g) => g.id).join(', ')})` : '';
      throw new InvalidInputError(
        `These elements were pushed up to ${group.largestPushPx}px by another change${which}; they are dynamic only if that change is.`,
        causeGroups.length > 0 ? `Judge ${causeGroups.map((g) => g.id).join(', ')} first. If it is not dynamic, use bug, or expected with a cited reason.` : 'Use bug, or expected with a cited reason.',
      );
    }
  }
  if (input.verdict === 'dynamic' && group.kind === 'new_screenshot') {
    throw new InvalidInputError('A new screenshot cannot be dynamic content.', 'Use expected with a cited reason, or bug.');
  }
  if (input.verdict === 'dynamic') {
    if ((input.reason ?? '').trim().length < MIN_REASON_CHARS) {
      throw new InvalidInputError('A dynamic verdict needs a reason.', 'Say in reason what the content is and why it differs on every run (a clock, a counter, a random id); otherwise use bug, or expected with a cited reason.');
    }
    checkHistory(file, group);
  }
}

// Content that varies on every run differs between most builds. Content that differed in none or a few of the
// comparisons was edited, once or twice, and has stayed: that is an edit, however recent. With too few earlier builds
// nothing shows variation either, and a verdict that ends in a permanent ignore region is not taken on a guess.
const MIN_DIFFERENCES = 2;
const varies = (element: ElementHistoryRead) => element.differentIn >= MIN_DIFFERENCES && element.differentIn * 2 > element.compared;
// The history follows an element's text and presence, so only these kinds of change can be checked against it; an
// image or a restyle that differs on every run shows no difference there.
const FOLLOWED_KINDS: ReadonlySet<string> = new Set(['text', 'new', 'missing']);
const MOSTLY = 0.5;

// The changed elements a group stands for on one of its screenshots, among those the history read followed. A group
// the review made itself names its elements. A group from the AI summary, or a pixel change, names none: its
// elements are the ones a rectangle of it mostly covers, or that mostly cover a rectangle. The first is a box drawn
// round an element, the second a box drawn round the changed pixels inside one (a few words of a full-width line);
// a neighbour the box only touches is neither.
export function groupElements(file: ReviewFile, group: ReviewGroup, member: ReviewMember): string[] {
  const read = file.history[member.screenshotId];
  if (group.kind === 'page_change') {
    const prefix = `${member.screenshotName}|`;
    return group.elements.filter((element) => element.startsWith(prefix)).map((element) => element.slice(prefix.length));
  }
  if (!read) return [];
  return Object.entries(read.elements).filter(([, element]) => member.rects.some((rect) => mostlyOverlap(element.box, rect))).map(([id]) => id);
}

function mostlyOverlap(a: Box, b: Box): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return width > 0 && height > 0 && smaller > 0 && (width * height) / smaller >= MOSTLY;
}

// One build cannot tell content that differs on every run from a change made once, so dynamic is taken only after the
// history of the group's screenshots was read during this review, and only when every changed text of the group is
// shown to vary.
function checkHistory(file: ReviewFile, group: ReviewGroup): void {
  for (const member of representatives(group)) {
    const read = file.history[member.screenshotId];
    const where = `screenshot ${member.screenshotId} ("${member.screenshotName}")`;
    if (!read) {
      throw new InvalidInputError(
        `The history of ${where} has not been read in this review.`,
        `Call smartui_get_screenshot_history with screenshot_id ${member.screenshotId} and no element_ids first: it follows every element whose content changed in this build and shows whether each differs in every build or changed only once.`,
      );
    }
    const own = groupElements(file, group, member);
    // An element the read did not follow is one whose text and presence did not change, unless the read was cut short.
    if (!read.complete && (group.kind !== 'page_change' || own.some((id) => !(id in read.elements)))) {
      throw new InvalidInputError(
        `More elements changed on ${where} than a history read follows, so this group cannot be shown to be dynamic.`,
        'Leave the group unjudged for a person, or use bug, or expected with a cited reason.',
      );
    }
    // The AI summary says what kind of change a group is. On a screenshot with page structure, a change of text that no
    // followed text element accounts for cannot be shown to vary, so it is not taken as dynamic on the reason alone. An
    // image or a colour is not text, and a screenshot without page structure has no elements to follow: for those the
    // reason is what there is, as it is for a pixel change in a build without an AI summary.
    const followedText = own.some((id) => FOLLOWED_KINDS.has(read.elements[id]?.kind ?? ''));
    if (!followedText && read.pageData !== false && group.ai && isTextContent(group.ai)) {
      throw new InvalidInputError(
        `The AI summary describes this group as a change of text on ${where}, but no changed text the history followed lies inside its rectangles, so it cannot be shown to vary between builds.`,
        `Call smartui_get_dom_changes with screenshot_id ${member.screenshotId} to see which element's text changed. If no element's text changed (text drawn in an image or a canvas), leave the group unjudged for a person, or use bug, or expected with a cited reason.`,
      );
    }
    const steady = own.filter((id) => {
      const element = read.elements[id];
      return element !== undefined && FOLLOWED_KINDS.has(element.kind) && !varies(element);
    });
    if (steady.length === 0) continue;
    const worst = read.elements[steady[0]!]!;
    const ids = steady.slice(0, MAX_IDS_IN_HINT).join(', ');
    if (worst.compared < MIN_DIFFERENCES) {
      throw new InvalidInputError(
        `There are too few earlier builds to show that the content on ${where} varies: ${worst.compared} build-to-build comparison(s) for ${ids}.`,
        'Leave the group unjudged for a person, or use bug, or expected with a cited reason. dynamic needs the content to have differed between most of the builds looked at, and at least twice.',
      );
    }
    throw new InvalidInputError(
      `History shows the content on ${where} differed in ${worst.differentIn} of ${worst.compared} build-to-build comparisons (${ids}): that is ${worst.differentIn === 0 ? 'content that has not varied between builds' : 'an edit'}, not content that varies on every run.`,
      'Use bug, or expected with a cited reason.',
    );
  }
}

// A change to what text says. The AI summary files these under its content category; a text that moved, resized or
// changed colour is filed under layout or colour, and keeps its words.
function isTextContent(ai: NonNullable<ReviewGroup['ai']>): boolean {
  if (ai.category.toLowerCase() !== 'content') return false;
  return ai.elementType.toLowerCase() === 'text' || ai.changeType.toUpperCase().startsWith('TEXT_');
}

export function toFinding(input: FindingInput, now: Date): Finding {
  return {
    verdict: input.verdict,
    description: input.description.trim(),
    reason: input.reason?.trim() || null,
    region: input.verdict === 'dynamic' ? (input.region ?? null) : null,
    submittedAt: now.toISOString(),
  };
}

export const OUTCOMES = ['pass', 'fail', 'needs_person'] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface ReviewSummary {
  outcome: Outcome;
  reviewed: number;
  total: number;
  approve: string[];
  reject: string[];
  // Regions the agent gave with a dynamic finding, in the pixels of the screenshot it gave them for.
  regions: { screenshotId: string; rect: Box; groupId: string }[];
  // Dynamic changes that came with no region: smartui_propose_regions turns them into regions on the page elements.
  // elementIds names the dynamic elements when the group knows them, since an area can hold other changes too.
  regionAreas: { screenshotId: string; areaIds: string[]; elementIds: string[]; groupId: string }[];
  // Why approvals and regions are left out, when they are.
  withheld: string | null;
  needsPerson: { groupId: string; why: string }[];
}

// Screenshots of the build that are not what the review was planned from.
export interface BuildChange {
  // Uploaded again, compared again or given another baseline since the plan, or no longer in the build.
  changedScreenshotIds: string[];
  // Open now and in no group of the plan.
  newOpenScreenshotIds: string[];
}

// Fail on any bug; pass only when every group is judged expected or dynamic; anything left open goes to a person.
// Approvals and regions change SmartUI for good, so they are proposed only from a review that judged every group; a
// bug is a bug whatever is left, so rejections are proposed as soon as one is found. A review whose build changed
// after it was planned proposes nothing and fails nothing: its verdicts are about images that may no longer be there.
export function summarize(file: ReviewFile, changed: BuildChange | null = null): ReviewSummary {
  const verdictsByScreenshot = new Map<string, (Verdict | 'open')[]>();
  const needsPerson: ReviewSummary['needsPerson'] = [];
  const regions: ReviewSummary['regions'] = [];
  const regionAreas: ReviewSummary['regionAreas'] = [];
  for (const group of file.groups) {
    if (!group.finding) {
      needsPerson.push({ groupId: group.id, why: group.kind === 'new_screenshot' ? 'new screenshot, not judged' : 'not reviewed' });
    }
    for (const member of group.members) {
      const list = verdictsByScreenshot.get(member.screenshotId) ?? [];
      list.push(group.finding ? group.finding.verdict : 'open');
      verdictsByScreenshot.set(member.screenshotId, list);
      // With no explicit region the changed areas are named, not masked as raw pixel boxes: a region belongs on the
      // element that varies, which smartui_propose_regions finds on each screenshot.
      if (group.finding?.verdict === 'dynamic' && !group.finding.region && member.areaIds.length > 0) {
        regionAreas.push({ screenshotId: member.screenshotId, areaIds: member.areaIds, elementIds: groupElements(file, group, member), groupId: group.id });
      }
    }
    // An explicit region was given in the representative screenshot's pixels, so emit it once for that screenshot only;
    // reusing it across members would duplicate it and place it in screenshots of a different size.
    if (group.finding?.verdict === 'dynamic' && group.finding.region) {
      const representative = group.members[0];
      if (representative) regions.push({ screenshotId: representative.screenshotId, rect: group.finding.region, groupId: group.id });
    }
  }
  const unjudged = new Set(file.truncatedScreenshotIds);
  if (file.truncatedGroups > 0) {
    needsPerson.push({ groupId: '-', why: `${file.truncatedGroups} more change group(s) beyond the review limit, on ${unjudged.size} screenshot(s) that are left out of the approve list` });
  }

  const approve: string[] = [];
  const reject: string[] = [];
  for (const [screenshotId, verdicts] of verdictsByScreenshot) {
    if (verdicts.includes('bug')) reject.push(screenshotId);
    // A screenshot with a change the limit cut has changes nobody judged, whatever its judged groups say.
    else if (verdicts.every((v) => v === 'expected' || v === 'dynamic') && !unjudged.has(screenshotId)) approve.push(screenshotId);
  }
  if (file.unplannedScreenshots > 0) {
    needsPerson.push({ groupId: '-', why: `${file.unplannedScreenshots} more open screenshot(s) were not looked at: one review plans a limited number. Review them by screenshot_name.` });
  }
  if (changed) {
    needsPerson.push({ groupId: '-', why: `${describeChange(changed)} Plan the review again with smartui_get_review_next and restart: true.` });
  }
  const reviewed = file.groups.filter((g) => g.finding).length;
  const open = file.groups.length - reviewed;
  const withheld = changed
    ? 'The build changed after this review was planned, so nothing is proposed from it. Plan the review again with smartui_get_review_next and restart: true.'
    : open > 0
      ? `${open} of ${file.groups.length} change group(s) are not judged yet, so no approval and no region is proposed. Judge them (smartui_get_review_next gives the next one), or leave them for a person.`
      : null;
  const outcome: Outcome = changed ? 'needs_person' : reject.length > 0 ? 'fail' : needsPerson.length === 0 ? 'pass' : 'needs_person';
  return {
    outcome,
    reviewed,
    total: file.groups.length,
    approve: withheld ? [] : approve,
    reject: changed ? [] : reject,
    regions: withheld ? [] : regions,
    regionAreas: withheld ? [] : regionAreas,
    withheld,
    needsPerson,
  };
}

export function describeChange(changed: BuildChange): string {
  const parts: string[] = [];
  if (changed.changedScreenshotIds.length > 0) parts.push(`${changed.changedScreenshotIds.length} screenshot(s) were uploaded again, compared again, given another baseline or removed`);
  if (changed.newOpenScreenshotIds.length > 0) parts.push(`${changed.newOpenScreenshotIds.length} screenshot(s) now need review and are in no group`);
  return `The build changed after this review was planned: ${parts.join(', and ')}.`;
}
