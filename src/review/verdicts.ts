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

// Content that varies on every run differs between most builds. Content that differed in none or one of the
// comparisons changed once, at some build, and has stayed: that is an edit, however recent. With fewer than two
// comparisons there is no telling, and the reason given is all there is to go on.
const MIN_COMPARISONS = 2;
const changedOnce = (read: ElementHistoryRead) => read.compared >= MIN_COMPARISONS && read.differentIn <= 1;

// One build cannot tell content that differs on every run from a change made once, so dynamic is taken only after the
// history of the group's screenshots was read during this review, and never against a history that shows a one-off.
// A group the review made itself names its elements, and each is checked. A group from the AI summary names none, so
// it is refused when every element followed on a screenshot is a one-off.
function checkHistory(file: ReviewFile, group: ReviewGroup): void {
  for (const member of representatives(group)) {
    const prefix = `${member.screenshotName}|`;
    const own = group.elements.filter((element) => element.startsWith(prefix)).map((element) => element.slice(prefix.length));
    const read = file.history[member.screenshotId];
    const unread = read ? own.filter((id) => !(id in read)) : own;
    if (!read || unread.length > 0) {
      const ids = unread.length > 0 ? ` and element_ids ${JSON.stringify(unread.slice(0, MAX_IDS_IN_HINT))}` : '';
      throw new InvalidInputError(
        read ? `The history read for screenshot ${member.screenshotId} does not cover the changed element(s) of this group.` : `The history of screenshot ${member.screenshotId} has not been read in this review.`,
        `Call smartui_get_screenshot_history with screenshot_id ${member.screenshotId}${ids} first: it shows whether the content differs in every build or changed only once.`,
      );
    }
    const followed = own.length > 0 ? own : Object.keys(read);
    const oneOff = followed.filter((id) => changedOnce(read[id]!));
    if (oneOff.length > 0 && (own.length > 0 || oneOff.length === followed.length)) {
      const worst = read[oneOff[0]!]!;
      throw new InvalidInputError(
        `History shows the content on screenshot ${member.screenshotId} ("${member.screenshotName}") differed in ${worst.differentIn} of ${worst.compared} build-to-build comparisons (${oneOff.slice(0, MAX_IDS_IN_HINT).join(', ')}). Content that changed once is not dynamic content.`,
        'Use bug, or expected with a cited reason.',
      );
    }
  }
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
  // Areas of dynamic changes that came with no region: smartui_propose_regions turns them into regions on the page elements.
  regionAreas: { screenshotId: string; areaIds: string[]; groupId: string }[];
  // Why approvals and regions are left out, when they are.
  withheld: string | null;
  needsPerson: { groupId: string; why: string }[];
}

// Screenshots of the build that are not what the review was planned from.
export interface BuildChange {
  // Compared again, uploaded again or removed since the plan.
  changedScreenshotIds: string[];
  // Open now and in no group of the plan.
  newOpenScreenshotIds: string[];
}

// Fail on any bug; pass only when every group is judged expected or dynamic; anything left open goes to a person.
// Approvals and regions change SmartUI for good, so they are proposed only from a review that judged every group of
// a build that is still the one it planned; a bug is a bug whatever is left, so rejections are always proposed.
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
        regionAreas.push({ screenshotId: member.screenshotId, areaIds: member.areaIds, groupId: group.id });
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
    needsPerson.push({ groupId: '-', why: `${describeChange(changed)} Start the review again with restart: true.` });
  }
  const reviewed = file.groups.filter((g) => g.finding).length;
  const open = file.groups.length - reviewed;
  const withheld = changed
    ? 'The build changed after this review was planned, so no approval and no region is proposed from it.'
    : open > 0
      ? `${open} of ${file.groups.length} change group(s) are not judged yet, so no approval and no region is proposed.`
      : null;
  const outcome: Outcome = reject.length > 0 ? 'fail' : needsPerson.length === 0 ? 'pass' : 'needs_person';
  return {
    outcome,
    reviewed,
    total: file.groups.length,
    approve: withheld ? [] : approve,
    reject,
    regions: withheld ? [] : regions,
    regionAreas: withheld ? [] : regionAreas,
    withheld,
    needsPerson,
  };
}

export function describeChange(changed: BuildChange): string {
  const parts: string[] = [];
  if (changed.changedScreenshotIds.length > 0) parts.push(`${changed.changedScreenshotIds.length} screenshot(s) were uploaded or compared again`);
  if (changed.newOpenScreenshotIds.length > 0) parts.push(`${changed.newOpenScreenshotIds.length} screenshot(s) now need review and are in no group`);
  return `The build changed after this review was planned: ${parts.join(', and ')}.`;
}
