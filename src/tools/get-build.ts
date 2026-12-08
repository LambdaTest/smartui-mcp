import { z } from 'zod/v4';
import { InvalidInputError } from '../errors.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { requireFound } from '../smartui/smartui-api.js';
import { buildId, projectId } from './inputs.js';
import { countByStatus, presentBuild, presentNetworkErrors } from './present.js';

const RECENT_BUILDS_MAX = 20;
const MAX_ERROR_PAGES = 20;
const MAX_CLI_ISSUES = 20;
const MAX_CLI_ISSUE_SCREENSHOTS = 10;

export const getBuild = defineTool({
  name: 'smartui_get_build',
  title: 'Get a SmartUI build',
  description:
    'Get one build of a SmartUI project with how many screenshots are in each status. Leave out build_id to get the ' +
    'latest build of the project. Set last to list the most recent builds instead, newest first, without the ' +
    'per-status counts. When resources (stylesheets, images, fonts) failed to load while the pages were captured, ' +
    'it lists them per screenshot as network_errors. Errors from the SmartUI CLI run itself (upload, discovery, ' +
    'comparison) are grouped under cli_errors. Read-only.',
  input: z.object({
    project_id: projectId,
    build_id: buildId.optional().describe('Build id; leave out for the latest build'),
    last: z.number().int().min(2).max(RECENT_BUILDS_MAX).optional().describe(`List this many recent builds, newest first (2 to ${RECENT_BUILDS_MAX}), instead of one build`),
  }).strict(),
  hints: READ_ONLY,
  async run(input, { api }) {
    if (input.last) {
      if (input.build_id) throw new InvalidInputError('Give build_id for one build or last for recent builds, not both.');
      const builds = await api.listBuilds(input.project_id, input.last, 0);
      return { summary: `${builds.length} most recent build(s), newest first.`, data: { builds: builds.map(presentBuild) } };
    }
    const build = input.build_id
      ? requireFound(await api.getBuild(input.project_id, input.build_id), `Build ${input.build_id} was not found in project ${input.project_id}.`)
      : requireFound(await api.getLatestBuild(input.project_id), `Project ${input.project_id} has no builds.`);
    const { screenshots } = await api.getBuildScreenshots(input.project_id, build.id, undefined, { fresh: true });
    const counts = countByStatus(screenshots);
    const needsReview = counts.changes_found + counts.under_review + counts.new;
    // Asked for only when the build recorded any, so a clean build costs no extra request.
    const failed = build.networkErrors > 0 ? await api.getBuildNetworkErrors(build.id).catch(() => []) : [];
    const pages = failed.filter((entry) => entry.errors.length > 0);
    const errors = pages.reduce((sum, entry) => sum + entry.errors.length, 0);
    const cli = await api.getBuildCliErrors(build.id).catch(() => null);
    const cliIssues = cli?.issues ?? [];
    const cliNote = cli && cli.total > 0 ? ` ${cli.errorCount} CLI error(s) and ${cli.warningCount} warning(s) in ${cliIssues.length} issue(s).` : '';
    return {
      summary: `Build ${build.number ?? build.name} (${build.status ?? 'unknown status'}): ${screenshots.length} screenshot(s), ${needsReview} need review.${errors > 0 ? ` ${errors} resource(s) failed to load on ${pages.length} page(s).` : ''}${cliNote}`,
      data: {
        build: presentBuild(build),
        screenshot_count: screenshots.length,
        screenshot_status_counts: counts,
        ...(pages.length > 0
          ? {
              network_errors: pages.slice(0, MAX_ERROR_PAGES).map((entry) => ({ screenshot: entry.screenshotName, page_url: entry.pageUrl, ...presentNetworkErrors(entry.errors) })),
              ...(pages.length > MAX_ERROR_PAGES ? { more_pages_with_network_errors: pages.length - MAX_ERROR_PAGES } : {}),
            }
          : {}),
        ...(cli && cli.total > 0
          ? {
              cli_errors: {
                total: cli.total,
                errors: cli.errorCount,
                warnings: cli.warningCount,
                issues: cliIssues.slice(0, MAX_CLI_ISSUES).map((issue) => ({
                  stage: issue.stage,
                  severity: issue.severity,
                  reason: issue.reason,
                  ...(issue.statusCode ? { status_code: issue.statusCode } : {}),
                  message: issue.message,
                  occurrences: issue.occurrences,
                  screenshot_count: issue.screenshotCount,
                  screenshots: issue.screenshots.slice(0, MAX_CLI_ISSUE_SCREENSHOTS).map((shot) => ({ name: shot.name, screenshot_id: shot.id })),
                })),
                ...(cliIssues.length > MAX_CLI_ISSUES ? { more_cli_issues: cliIssues.length - MAX_CLI_ISSUES } : {}),
              },
            }
          : {}),
      },
    };
  },
});
