import { z } from 'zod/v4';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { requireFound } from '../smartui/smartui-api.js';
import { buildId, projectId } from './inputs.js';
import { countByStatus, presentBuild } from './present.js';

export const getBuild = defineTool({
  name: 'smartui_get_build',
  title: 'Get a SmartUI build',
  description:
    'Get one build of a SmartUI project with how many screenshots are in each status. Leave out build_id to get the ' +
    'latest build of the project. Read-only.',
  input: z.object({
    project_id: projectId,
    build_id: buildId.optional().describe('Build id; leave out for the latest build'),
  }).strict(),
  hints: READ_ONLY,
  async run(input, { api }) {
    const build = input.build_id
      ? requireFound(await api.getBuild(input.project_id, input.build_id), `Build ${input.build_id} was not found in project ${input.project_id}.`)
      : requireFound(await api.getLatestBuild(input.project_id), `Project ${input.project_id} has no builds.`);
    const { screenshots } = await api.getBuildScreenshots(input.project_id, build.id);
    const counts = countByStatus(screenshots);
    const needsReview = counts.changes_found + counts.under_review + counts.new;
    return {
      summary: `Build ${build.number ?? build.name} (${build.status ?? 'unknown status'}): ${screenshots.length} screenshot(s), ${needsReview} need review.`,
      data: { build: presentBuild(build), screenshot_count: screenshots.length, screenshot_status_counts: counts },
    };
  },
});
