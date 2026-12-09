import { z } from 'zod/v4';
import { defaultComparison } from '../domain/comparison.js';
import { paginate } from '../domain/paging.js';
import { AppError, ErrorCode } from '../errors.js';
import { SCREENSHOT_STATUSES, type Screenshot } from '../domain/types.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { requireFound } from '../smartui/smartui-api.js';
import { buildId, limit, page, projectId } from './inputs.js';
import { presentScreenshot } from './present.js';

const input = z.object({
  project_id: projectId,
  build_id: buildId.optional().describe('Build id, from smartui_get_build; leave out for the latest build of the project'),
  status: z.enum(SCREENSHOT_STATUSES).optional().describe('Only screenshots with this status'),
  name: z.string().trim().min(1).max(300).optional().describe('Part of the screenshot name to match, case-insensitive'),
  browser: z.string().trim().min(1).max(100).optional().describe('Browser or device to match, case-insensitive'),
  viewport: z.string().trim().min(1).max(100).optional().describe('Viewport to match, e.g. 1366 or "iPhone 14"'),
  document: z.string().trim().min(1).max(300).optional().describe('Only the pages of this uploaded PDF, by its file name'),
  page,
  limit,
}).strict();

export const listScreenshots = defineTool({
  name: 'smartui_list_screenshots',
  title: 'List screenshots in a SmartUI build',
  description:
    'List the screenshots of a build with their status, mismatch percentage and variant (browser and viewport). ' +
    'Filter by status, name, browser, viewport or document. Each page of an uploaded PDF is one row, with its document ' +
    'and page. Each row has screenshot_id, which the other screenshot tools take, and dashboard_url, which opens that ' +
    'screenshot in the SmartUI dashboard (where its address is known), and comparison: layout when the screenshot ' +
    'was taken in layout mode, otherwise strict or smart_ignore as the build compares. Layout mode is set per ' +
    'screenshot, so one build can mix them. Leave out build_id for the latest ' +
    'build; the result names the build_id it used, which the other tools need. Paged. Read-only.',
  input,
  hints: READ_ONLY,
  async run(args, { api, links }) {
    const latest = args.build_id ? null : requireFound(await api.getLatestBuild(args.project_id), `Project ${args.project_id} has no builds.`);
    const buildId = args.build_id ?? latest!.id;
    // Without these each row just has no comparison field; the list itself does not depend on them.
    const optional = <T>(read: Promise<T>) =>
      read.catch((error: unknown) => {
        if (error instanceof AppError && error.code === ErrorCode.Cancelled) throw error;
        return null;
      });
    const [{ build, screenshots }, gdpr, modes, stored] = await Promise.all([
      api.getBuildScreenshots(args.project_id, buildId, undefined, { fresh: true }),
      api.projectGdpr(args.project_id),
      optional(api.getLayoutModeNames(args.project_id, buildId)),
      // The build endpoint's strategy, which the diff tools go by; the screenshot list reports it differently.
      latest ? Promise.resolve(latest) : optional(api.getBuild(args.project_id, buildId)),
    ]);
    // Read in part (a very large build), the modes are left out rather than guessed.
    const known = modes?.complete && stored ? modes : null;
    const layoutNames = new Set(known?.layout ?? []);
    // A page of a PDF is never compared in layout mode.
    const comparisonOf = (screenshot: Screenshot) => (!screenshot.document && layoutNames.has(screenshot.name) ? 'layout' : defaultComparison(stored?.comparisonStrategy));
    // An omni build is in an omni project, which keeps its links should a response not name the project.
    const at = { projectId: args.project_id, buildId, category: build.category ?? (build.type === 'omni' ? 'omni' : null), gdpr };
    const buildUrl = links.build(at, build.name || latest?.name || '');
    const matching = screenshots.filter(matches(args));
    const { items, page: pageInfo } = paginate(matching, args.page, args.limit);
    const which = latest ? `Latest build ${latest.number ?? latest.name} (build_id ${buildId}): ` : '';
    return {
      summary: `${which}${pageInfo.total} of ${screenshots.length} screenshot(s) match; showing ${items.length}.`,
      data: {
        build_id: buildId,
        ...(buildUrl ? { build_dashboard_url: buildUrl } : {}),
        screenshots: items.map((screenshot) => {
          const url = links.screenshot(at, screenshot);
          return { ...presentScreenshot(screenshot), ...(known ? { comparison: comparisonOf(screenshot) } : {}), ...(url ? { dashboard_url: url } : {}) };
        }),
        page: pageInfo,
      },
    };
  },
});

function matches(filter: z.infer<typeof input>) {
  const contains = (value: string | null, part: string | undefined) => !part || (value ?? '').toLowerCase().includes(part.toLowerCase());
  return (screenshot: Screenshot) =>
    (!filter.status || screenshot.status === filter.status) &&
    contains(screenshot.name, filter.name) &&
    (!filter.document || screenshot.document?.name === filter.document) &&
    contains(screenshot.browser, filter.browser) &&
    contains(screenshot.viewport, filter.viewport);
}
