import { z } from 'zod/v4';
import { normalizeText } from '../domain/elements.js';
import type { BuildIssue, Screenshot } from '../domain/types.js';
import { AppError, ErrorCode, InvalidInputError } from '../errors.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { requireFound } from '../smartui/smartui-api.js';
import { buildId, projectId } from './inputs.js';
import { countByStatus, presentBuild, presentNetworkErrors } from './present.js';

const RECENT_BUILDS_MAX = 20;
const MAX_ERROR_PAGES = 20;
const MAX_BUILD_ISSUES = 20;
const MAX_ISSUE_SCREENSHOTS = 10;

export const getBuild = defineTool({
  name: 'smartui_get_build',
  title: 'Get a SmartUI build',
  description:
    'Get one build of a SmartUI project with how many screenshots are in each status. Leave out build_id to get the ' +
    'latest build of the project. Set last to list the most recent builds instead, newest first, without the ' +
    'per-status counts. When resources (stylesheets, images, fonts) failed to load while the pages were captured, ' +
    'it lists them per screenshot as network_errors. Errors and warnings recorded for the run itself, whether the ' +
    'SmartUI CLI reported them or SmartUI hit them while rendering or processing a snapshot, are grouped under ' +
    'build_issues: issue_count is 0 when the run recorded none, otherwise there is one entry per issue with its type ' +
    '(where it came from), reason, how often it occurred and the screenshot names it affected, each with the ' +
    'screenshot_ids of that name in this build. build_issues_unavailable ' +
    'means they could not be read, not that there were none. Read-only.',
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
    // Network errors are asked for only when the build recorded any; a build carries no such count for its issues, so those are always asked for.
    const [failed, issues] = await Promise.all([
      build.networkErrors > 0 ? api.getBuildNetworkErrors(build.id).catch(() => []) : [],
      api.getBuildIssues(build.id, MAX_BUILD_ISSUES).catch((error: unknown) => {
        if (error instanceof AppError && error.code === ErrorCode.Cancelled) throw error;
        return null;
      }),
    ]);
    const pages = failed.filter((entry) => entry.errors.length > 0);
    const errors = pages.reduce((sum, entry) => sum + entry.errors.length, 0);
    const shownIssues = (issues?.issues ?? []).slice(0, MAX_BUILD_ISSUES);
    const issuesNote = !issues
      ? ' The issues of this build could not be read.'
      : issues.total > 0
        ? ` The run recorded ${issues.total} issue(s): ${issues.errorCount} error(s), ${issues.warningCount} warning(s).`
        : '';
    return {
      summary: `Build ${build.number ?? build.name} (${build.status ?? 'unknown status'}): ${screenshots.length} screenshot(s), ${needsReview} need review.${errors > 0 ? ` ${errors} resource(s) failed to load on ${pages.length} page(s).` : ''}${issuesNote}`,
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
        ...(!issues ? { build_issues_unavailable: true } : {}),
        ...(issues
          ? {
              build_issues: {
                issue_count: issues.total,
                error_issues: issues.errorCount,
                warning_issues: issues.warningCount,
                issues: shownIssues.map((issue) => ({
                  type: issue.type,
                  severity: issue.severity,
                  reason: issue.reason,
                  ...(issue.statusCode ? { status_code: issue.statusCode } : {}),
                  message: normalizeText(issue.message),
                  ...(issue.trace ? { trace: normalizeText(issue.trace) } : {}),
                  ...(issue.firstSeenAt ? { first_seen_at: issue.firstSeenAt } : {}),
                  occurrences: issue.occurrences,
                  screenshot_count: issue.screenshotCount,
                  ...affectedScreenshots(issue, screenshots),
                })),
                ...(issues.total > shownIssues.length ? { more_build_issues: issues.total - shownIssues.length } : {}),
              },
            }
          : {}),
      },
    };
  },
});

// The Issues API names the screenshots of an issue, but the ids it gives beside a name are not all screenshots of
// the build: some are comparison rows and some are rows a later upload replaced, and no other tool accepts those.
// So an issue lists each name once, with the ids the API gave when every one of them is a screenshot of this build,
// and otherwise with the ids this build has under that name.
function affectedScreenshots(issue: BuildIssue, inBuild: readonly Screenshot[]) {
  const known = new Set(inBuild.map((s) => s.id));
  const idsByName = new Map<string, string[]>();
  for (const shot of issue.screenshots) idsByName.set(shot.name, [...(idsByName.get(shot.name) ?? []), ...(shot.id ? [shot.id] : [])]);
  const names = [...idsByName].slice(0, MAX_ISSUE_SCREENSHOTS);
  const more = Math.max(issue.screenshotCount, idsByName.size) - names.length;
  return {
    screenshots: names.map(([name, ids]) => {
      const given = [...new Set(ids)];
      const exact = given.length > 0 && given.every((id) => known.has(id));
      return { name, screenshot_ids: exact ? given : inBuild.filter((s) => s.name === name).map((s) => s.id) };
    }),
    ...(more > 0 ? { more_screenshots: more } : {}),
  };
}
