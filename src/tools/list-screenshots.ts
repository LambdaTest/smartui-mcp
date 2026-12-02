import { z } from 'zod/v4';
import { paginate } from '../domain/paging.js';
import { SCREENSHOT_STATUSES, type Screenshot } from '../domain/types.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { buildId, limit, page, projectId } from './inputs.js';
import { presentScreenshot } from './present.js';

const input = z.object({
  project_id: projectId,
  build_id: buildId,
  status: z.enum(SCREENSHOT_STATUSES).optional().describe('Only screenshots with this status'),
  name: z.string().trim().min(1).max(300).optional().describe('Part of the screenshot name to match, case-insensitive'),
  browser: z.string().trim().min(1).max(100).optional().describe('Browser or device to match, case-insensitive'),
  viewport: z.string().trim().min(1).max(100).optional().describe('Viewport to match, e.g. 1366 or "iPhone 14"'),
  page,
  limit,
}).strict();

export const listScreenshots = defineTool({
  name: 'smartui_list_screenshots',
  title: 'List screenshots in a SmartUI build',
  description:
    'List the screenshots of a build with their status, mismatch percentage and variant (browser and viewport). ' +
    'Filter by status, name, browser or viewport. Each row has ss_id, which the other screenshot tools take. Paged. Read-only.',
  input,
  hints: READ_ONLY,
  async run(args, { api }) {
    const { screenshots } = await api.getBuildScreenshots(args.project_id, args.build_id);
    const matching = screenshots.filter(matches(args));
    const { items, page: pageInfo } = paginate(matching, args.page, args.limit);
    return {
      summary: `${pageInfo.total} of ${screenshots.length} screenshot(s) match; showing ${items.length}.`,
      data: { screenshots: items.map(presentScreenshot), page: pageInfo },
    };
  },
});

function matches(filter: z.infer<typeof input>) {
  const contains = (value: string | null, part: string | undefined) => !part || (value ?? '').toLowerCase().includes(part.toLowerCase());
  return (screenshot: Screenshot) =>
    (!filter.status || screenshot.status === filter.status) &&
    contains(screenshot.name, filter.name) &&
    contains(screenshot.browser, filter.browser) &&
    contains(screenshot.viewport, filter.viewport);
}
