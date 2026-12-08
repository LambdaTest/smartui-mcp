import { DRIFT_LIMIT_PX } from '../domain/classify.js';
import type { Box } from '../domain/types.js';
import { InvalidInputError } from '../errors.js';
import type { Finding, ReviewFile, ReviewGroup, Verdict } from './model.js';

export interface FindingInput {
  verdict: Verdict;
  description: string;
  reason?: string | undefined;
  region?: Box | undefined;
}

const MIN_REASON_CHARS = 10;

// The rules a finding must meet before it is recorded; each one names how to fix the input.
export function checkFinding(file: ReviewFile, group: ReviewGroup, input: FindingInput): void {
  const representative = group.members[0];
  if (group.kind === 'page_change' || group.kind === 'pixel_change' || group.kind === 'ai_change') {
    const seen = new Set(representative ? (file.evidence[representative.screenshotId] ?? []) : []);
    const missing = representative?.areaIds.filter((id) => !seen.has(id)) ?? [];
    if (representative && missing.length > 0) {
      throw new InvalidInputError(
        `No evidence has been fetched for ${missing.join(', ')} of screenshot ${representative.screenshotId}.`,
        `Call smartui_get_change_evidence with screenshot_id ${representative.screenshotId} and area_ids ${JSON.stringify(missing)} first.`,
      );
    }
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
  regions: { screenshotId: string; rect: Box; groupId: string }[];
  needsPerson: { groupId: string; why: string }[];
}

// Fail on any bug; pass only when every group is judged expected or dynamic; anything left open goes to a person.
export function summarize(file: ReviewFile): ReviewSummary {
  const verdictsByScreenshot = new Map<string, (Verdict | 'open')[]>();
  const needsPerson: ReviewSummary['needsPerson'] = [];
  const regions: ReviewSummary['regions'] = [];
  for (const group of file.groups) {
    if (!group.finding) {
      needsPerson.push({ groupId: group.id, why: group.kind === 'new_screenshot' ? 'new screenshot, not judged' : 'not reviewed' });
    }
    for (const member of group.members) {
      const list = verdictsByScreenshot.get(member.screenshotId) ?? [];
      list.push(group.finding ? group.finding.verdict : 'open');
      verdictsByScreenshot.set(member.screenshotId, list);
      // With no explicit region the whole changed area is dynamic, so each member masks its own rects in its own pixels.
      if (group.finding?.verdict === 'dynamic' && !group.finding.region) {
        for (const rect of member.rects) regions.push({ screenshotId: member.screenshotId, rect, groupId: group.id });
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
  const reviewed = file.groups.filter((g) => g.finding).length;
  const outcome: Outcome = reject.length > 0 ? 'fail' : needsPerson.length === 0 ? 'pass' : 'needs_person';
  return { outcome, reviewed, total: file.groups.length, approve, reject, regions, needsPerson };
}
