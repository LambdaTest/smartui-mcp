import { z } from 'zod/v4';
import { buildComparison } from '../domain/comparison.js';
import { normalizeText } from '../domain/elements.js';
import type { Build, BuildIssue, Screenshot } from '../domain/types.js';
import { AppError, ErrorCode, InvalidInputError, NotFoundError } from '../errors.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { requireFound, type SmartUIApi } from '../smartui/smartui-api.js';
import { buildId, projectId } from './inputs.js';
import { countByStatus, presentBuild, presentNetworkErrors } from './present.js';

// Names of layout-mode screenshots shown with a build; the count covers all of them.
const MAX_LAYOUT_NAMES = 20;

const RECENT_BUILDS_MAX = 20;
const MAX_ERROR_PAGES = 20;
const MAX_BUILD_ISSUES = 20;
const MAX_ISSUE_SCREENSHOTS = 10;

export const getBuild = defineTool({
  name: 'smartui_get_build',
  title: 'Get a SmartUI build',
  description:
    'Get one build of a SmartUI project with how many screenshots are in each status. Leave out build_id to get the ' +
    'latest build of the project, or find a build by build_number or build_name instead of its id. Set last to list ' +
    'builds instead, newest first: last is the page size and page moves through all the builds of the project, with ' +
    'the total. A build is always looked up inside a project; SmartUI has no lookup by build id alone. overall_status ' +
    'is the build\'s result as the dashboard shows it (approved, pending-approval, partially-rejected, rejected, error); ' +
    'use it to say whether a run passed or failed. status only says whether SmartUI finished processing (completed, ' +
    'running): an errored build is completed too. comparison_strategy is the strategy SmartUI stores for the build; ' +
    'with one build, comparison says how its screenshots are compared: strict, smart_ignore, layout, or mixed when ' +
    'only some screenshots were taken in layout mode (layout_mode_screenshots names them). With one build, ' +
    'it lists per-status counts. When resources (stylesheets, images, fonts) failed to load while the pages were captured, ' +
    'it lists them per screenshot as network_errors. Errors and warnings recorded for the run itself, whether the ' +
    'SmartUI CLI reported them or SmartUI hit them while rendering or processing a snapshot, are grouped under ' +
    'build_issues: issue_count is 0 when the run recorded none, otherwise there is one entry per issue with its type ' +
    '(where it came from), reason, how often it occurred and the screenshot names it affected, each with the ' +
    'screenshot_ids of that name in this build. build_issues_unavailable ' +
    'means they could not be read, not that there were none. dashboard_url opens the build in the SmartUI dashboard. Read-only.',
  input: z.object({
    project_id: projectId,
    build_id: buildId.optional().describe('Build id; leave out for the latest build'),
    build_number: z.number().int().min(1).max(10_000_000).optional().describe('Find the build by its number in the project, instead of build_id'),
    build_name: z.string().trim().min(1).max(300).optional().describe('Find the build by its exact name, instead of build_id; the newest when several share it'),
    last: z.number().int().min(2).max(RECENT_BUILDS_MAX).optional().describe(`List builds, newest first, this many to a page (2 to ${RECENT_BUILDS_MAX}), instead of one build`),
    page: z.number().int().min(1).max(100_000).optional().describe('With last: which page of the build list, starting at 1'),
  }).strict(),
  hints: READ_ONLY,
  async run(input, { api, links }) {
    const chosen = [input.build_id, input.build_number, input.build_name, input.last].filter((v) => v !== undefined).length;
    if (chosen > 1) throw new InvalidInputError('Give one of build_id, build_number, build_name or last, or none of them for the latest build.');
    if (input.page !== undefined && input.last === undefined) throw new InvalidInputError('page goes with last, which lists builds.', 'Add last (the page size) to list builds.');
    // Read after a build list, which names the project's GDPR flag, so this is normally answered without a request.
    const present = async (build: Build) => presentBuild(build, links.build({ projectId: input.project_id, gdpr: await api.projectGdpr(input.project_id) }, build.name));
    if (input.last) {
      const page = input.page ?? 1;
      const { builds, total } = await api.findBuilds(input.project_id, { limit: input.last, offset: (page - 1) * input.last });
      const first = (page - 1) * input.last + 1;
      return {
        summary: builds.length > 0 ? `Builds ${first} to ${first + builds.length - 1} of ${total}, newest first.` : `No builds on page ${page}; the project has ${total}.`,
        data: { builds: await Promise.all(builds.map(present)), page: { page, limit: input.last, total, has_more: first - 1 + builds.length < total } },
      };
    }
    const build =
      input.build_number !== undefined || input.build_name !== undefined
        ? await findBuild(api, input.project_id, { number: input.build_number, name: input.build_name })
        : input.build_id
          ? requireFound(
              await api.getBuild(input.project_id, input.build_id),
              `Build ${input.build_id} was not found in project ${input.project_id}.`,
              'A build is looked up inside its project: if it belongs to another project, pass that project_id. smartui_list_projects lists the projects.',
            )
          : requireFound(await api.getLatestBuild(input.project_id), `Project ${input.project_id} has no builds.`);
    const [{ screenshots }, modes] = await Promise.all([
      api.getBuildScreenshots(input.project_id, build.id, undefined, { fresh: true }),
      // Without it the build has no comparison field; nothing else depends on it.
      api.getLayoutModeNames(input.project_id, build.id).catch((error: unknown) => {
        if (error instanceof AppError && error.code === ErrorCode.Cancelled) throw error;
        return null;
      }),
    ]);
    // comparison_strategy is what SmartUI stores for the build; layout mode is per screenshot, so the build may mix.
    const comparison = modes?.complete
      ? {
          comparison: buildComparison(build.comparisonStrategy, modes),
          ...(modes.layout.length > 0
            ? { layout_mode_screenshots: { count: modes.layout.length, of: modes.names.length, names: modes.layout.slice(0, MAX_LAYOUT_NAMES) } }
            : {}),
        }
      : {};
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
      summary: `Build ${build.number ?? build.name} (${build.overallStatus ?? 'unknown status'}${build.status && build.status !== build.overallStatus ? `; processing ${build.status}` : ''}): ${screenshots.length} screenshot(s), ${needsReview} need review.${errors > 0 ? ` ${errors} resource(s) failed to load on ${pages.length} page(s).` : ''}${issuesNote}`,
      data: {
        build: { ...(await present(build)), ...comparison },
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

const SEARCH_PAGE = 100;
const SEARCH_PAGES = 5;
const SCAN_PAGES = 50;
const MAX_SUGGESTED = 5;
const NUMBER_WINDOW = 50;
const NUMBER_STEPS = 12;

async function findBuild(api: SmartUIApi, projectId: string, wanted: { number?: number | undefined; name?: string | undefined }): Promise<Build> {
  return wanted.number !== undefined ? findBuildByNumber(api, projectId, wanted.number) : findBuildByName(api, projectId, wanted.name!);
}

// Builds are listed newest first and numbered in the order they were made, so a number is found by its place in the
// list: the first window says about how far down to look, and each window after that halves what is left, which
// also copes with numbers that have gaps. Should the list not be in number order after all, the place means
// nothing, so a miss is confirmed by reading the list through. SmartUI's search would not do: it also matches the
// digits inside names, branches and commit ids, and returns the newest of those first.
async function findBuildByNumber(api: SmartUIApi, projectId: string, number: number): Promise<Build> {
  const tried = new Set<number>();
  let offset = 0;
  let low = 0;
  let high = Number.POSITIVE_INFINITY;
  // Whether a window read was out of number order; only then is the place of a number no guide to where it is.
  let ordered = true;
  const missing = () => new NotFoundError(`Project ${projectId} has no build number ${number}.`, 'List its builds with last and page to see the numbers there are.');
  for (let step = 0; step < NUMBER_STEPS && !tried.has(offset); step++) {
    tried.add(offset);
    const { builds, total } = await api.findBuilds(projectId, { limit: NUMBER_WINDOW, offset });
    const match = builds.find((build) => build.number === number);
    if (match) return match;
    const numbers = builds.map((build) => build.number).filter((n): n is number => n !== null);
    if (numbers.some((n, i) => i > 0 && n >= numbers[i - 1]!)) ordered = false;
    if (numbers.length === 0) break;
    const newest = Math.max(...numbers);
    const oldest = Math.min(...numbers);
    high = Math.min(high, total);
    if (number > newest) high = Math.min(high, offset);
    else if (number < oldest) low = Math.max(low, offset + builds.length);
    // Between the newest and the oldest of an ordered window and not in it: there is no such build.
    else if (ordered) throw missing();
    else break;
    if (low >= high) {
      if (ordered) throw missing();
      break;
    }
    const byDistance = offset + (newest - number) - Math.floor(NUMBER_WINDOW / 2);
    offset = step === 0 ? Math.min(Math.max(byDistance, low), high - 1) : Math.floor((low + high) / 2);
  }
  // A window out of number order, or a search that ran out of steps: the list is read through, up to a limit.
  for (let page = 0; page < SCAN_PAGES; page++) {
    const { builds, total } = await api.findBuilds(projectId, { limit: SEARCH_PAGE, offset: page * SEARCH_PAGE });
    const match = builds.find((build) => build.number === number);
    if (match) return match;
    if (builds.length < SEARCH_PAGE || (page + 1) * SEARCH_PAGE >= total) throw missing();
  }
  throw new NotFoundError(`Build number ${number} is not among the newest ${SCAN_PAGES * SEARCH_PAGE} builds of project ${projectId}.`, 'List its builds with last and page, or look it up by build_name.');
}

// SmartUI searches builds by a word their name, number, branch or commit contains, so the builds it returns are
// narrowed here to the one with exactly this name. Several builds can share a name; the newest is taken.
async function findBuildByName(api: SmartUIApi, projectId: string, name: string): Promise<Build> {
  const seen: Build[] = [];
  for (let page = 0; page < SEARCH_PAGES; page++) {
    const { builds, total } = await api.findBuilds(projectId, { limit: SEARCH_PAGE, offset: page * SEARCH_PAGE, search: name });
    const match = builds.find((build) => build.name.toLowerCase() === name.toLowerCase());
    if (match) return match;
    seen.push(...builds);
    if (builds.length < SEARCH_PAGE || seen.length >= total) break;
  }
  const close = seen.slice(0, MAX_SUGGESTED).map((build) => `"${build.name}" (#${build.number ?? '?'}, ${build.id})`);
  throw new NotFoundError(
    `Project ${projectId} has no build named exactly "${name}".`,
    close.length > 0 ? `Builds whose name, branch or commit contains it: ${close.join(', ')}.` : 'List its builds with last and page to see the names there are.',
  );
}
