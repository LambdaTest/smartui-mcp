import { intersects } from '../domain/geometry.js';
import type { Area, Box, Screenshot } from '../domain/types.js';
import type { AISummary } from '../smartui/smartui-api.js';
import type { ReviewGroup, ReviewMember } from './model.js';

export interface AIPlanShot {
  screenshot: Screenshot;
  variant: string;
  areas: Area[];
}

// Review groups from a build's stored AI summary: one per AI group, on the screenshots under review. Each member
// names the diff areas the group's boxes fall in, so evidence is asked for and checked exactly as for any other
// group. The areas no AI group touches are returned, because a change the summary left out still has to be judged.
export function planAIGroups(summary: AISummary, shots: ReadonlyMap<string, AIPlanShot>): { groups: Omit<ReviewGroup, 'id'>[]; uncovered: Map<string, Area[]> } {
  const covered = new Map<string, Set<string>>();
  const groups: Omit<ReviewGroup, 'id'>[] = [];
  for (const [category, changes] of Object.entries(summary.categories)) {
    for (const change of changes) {
      const members: ReviewMember[] = [];
      for (const on of change.screenshots) {
        const shot = shots.get(on.id);
        if (!shot) continue;
        const touched = shot.areas.filter((area) => on.boxes.some((box) => intersects(box, area.rect)));
        // Boxes that meet no area cannot say where to look, so the whole screenshot is the evidence.
        const areas = touched.length > 0 ? touched : shot.areas;
        const seen = covered.get(on.id) ?? new Set<string>();
        for (const area of areas) seen.add(area.id);
        covered.set(on.id, seen);
        members.push({
          screenshotId: on.id,
          screenshotName: shot.screenshot.name,
          variant: shot.variant,
          areaIds: areas.map((area) => area.id),
          rects: on.boxes.length > 0 ? on.boxes.map(plain) : areas.map((area) => area.rect),
          document: shot.screenshot.document !== null,
        });
      }
      if (members.length === 0) continue;
      groups.push({
        kind: 'ai_change',
        summary: change.description && change.description !== change.title ? `${change.title}: ${change.description}` : change.title,
        labels: [change.likelyBug ? 'bug_candidate' : 'needs_verdict'],
        largestMovePx: 0,
        largestPushPx: 0,
        elements: [],
        causes: [],
        members,
        finding: null,
        ai: {
          groupId: change.groupId,
          category,
          changeType: change.changeType,
          elementType: change.elementType,
          likelyBug: change.likelyBug,
          bugSignals: change.bugSignals,
          action: change.action,
          actionId: change.actionId,
        },
      });
    }
  }
  // What the AI flagged goes first, then what reaches the most screenshots.
  groups.sort((a, b) => Number(b.ai?.likelyBug ?? false) - Number(a.ai?.likelyBug ?? false) || b.members.length - a.members.length);
  const uncovered = new Map<string, Area[]>();
  for (const [id, shot] of shots) {
    const left = shot.areas.filter((area) => !covered.get(id)?.has(area.id));
    if (left.length > 0) uncovered.set(id, left);
  }
  return { groups, uncovered };
}

const plain = (box: Box): Box => ({ x: box.x, y: box.y, width: box.width, height: box.height });
