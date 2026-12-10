// smartui_get_build surfaces every error and warning recorded for the run (GET /build/{id}/errors?source=all&view=grouped), grouped by issue.
import { describe, expect, it, vi } from 'vitest';
import type { BuildIssue } from '../src/domain/types.js';
import { AppError, ErrorCode } from '../src/errors.js';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { data, testContext, text } from './helpers/context.js';
import { build, screenshot } from './helpers/fixtures.js';

const BID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const at = { project_id: 'p', build_id: BID };

const issue = (over: Partial<BuildIssue> = {}): BuildIssue => ({
  type: 'cli-error',
  severity: 'error',
  reason: 'UPLOAD_FAILED',
  statusCode: '500',
  message: 'upload failed',
  trace: null,
  firstSeenAt: null,
  occurrences: 40,
  screenshotCount: 1,
  screenshots: [{ name: 'Home', id: 'ss-1' }],
  ...over,
});

function setup() {
  const ctx = testContext();
  ctx.api.builds.set(BID, build({ id: BID, name: 'release-1' }));
  ctx.api.screenshots = { build: { id: BID, name: 'release-1' }, screenshots: [screenshot({ id: 'ss-1', name: 'Home' })] };
  return ctx;
}

describe('smartui_get_build issues of the run', () => {
  it('lists the issues and counts issues, not occurrences, in the summary', async () => {
    const ctx = setup();
    ctx.api.buildIssues = {
      total: 2,
      errorCount: 1,
      warningCount: 1,
      issues: [
        issue({ trace: 'The upload   was refused.\nRetry the run.', firstSeenAt: '2026-12-07T10:00:00Z' }),
        issue({ type: 'render-snapshot-warning', severity: 'warning', reason: 'UNKNOWN', statusCode: null, message: 'page was slow', occurrences: 1, screenshots: [{ name: 'Home', id: null }] }),
      ],
    };
    const result = await ctx.registry.call('smartui_get_build', at);
    expect(text(result)).toContain('The run recorded 2 issue(s): 1 error(s), 1 warning(s).');
    const issues = data(result).build_issues;
    expect(issues).toMatchObject({ issue_count: 2, error_issues: 1, warning_issues: 1 });
    expect(issues.more_build_issues).toBeUndefined();
    expect(issues.issues[0]).toEqual({
      type: 'cli-error',
      severity: 'error',
      reason: 'UPLOAD_FAILED',
      status_code: '500',
      message: 'upload failed',
      trace: 'The upload was refused. Retry the run.',
      first_seen_at: '2026-12-07T10:00:00Z',
      occurrences: 40,
      screenshot_count: 1,
      screenshots: [{ name: 'Home', screenshot_ids: ['ss-1'] }],
    });
    expect(issues.issues[1]).toEqual({ type: 'render-snapshot-warning', severity: 'warning', reason: 'UNKNOWN', message: 'page was slow', occurrences: 1, screenshot_count: 1, screenshots: [{ name: 'Home', screenshot_ids: ['ss-1'] }] });
    expect(data(result).build_issues_unavailable).toBeUndefined();
  });

  it('lists each affected screenshot name once, with ids that are screenshots of this build', async () => {
    const ctx = setup();
    const shot = (id: string, name: string, browser: string, comparisonId: string) => screenshot({ id, name, browser, comparisonId });
    ctx.api.screenshots = {
      build: { id: BID, name: 'release-1' },
      screenshots: [shot('co-c', 'checkout', 'chrome', 'cmp-1'), shot('co-f', 'checkout', 'firefox', 'cmp-2'), shot('ho-c', 'home', 'chrome', 'cmp-3'), shot('ho-f', 'home', 'firefox', 'cmp-4'), shot('pr-c', 'pricing', 'chrome', 'cmp-5'), shot('pr-f', 'pricing', 'firefox', 'cmp-6')],
    };
    // What the Issues API returns for a warning raised once per snapshot name: every row it has under that name,
    // which includes comparison rows (cmp-*) and rows a later upload replaced (gone-*), cut at ten.
    const listed = [['checkout', 'co-c'], ['checkout', 'co-f'], ['checkout', 'gone-1'], ['checkout', 'gone-2'], ['home', 'cmp-4'], ['home', 'cmp-3'], ['home', 'ho-c'], ['home', 'ho-f'], ['pricing', 'pr-f'], ['pricing', 'cmp-6']];
    const exact = issue({ type: 'render-error', message: 'firefox render failed', screenshotCount: 1, occurrences: 1, screenshots: [{ name: 'home', id: 'ho-f' }] });
    ctx.api.buildIssues = { total: 2, errorCount: 1, warningCount: 1, issues: [issue({ type: 'cli-warning', severity: 'warning', occurrences: 4, screenshotCount: 4, screenshots: listed.map(([name, id]) => ({ name: name!, id: id! })) }), exact] };
    const [warning, renderError] = data(await ctx.registry.call('smartui_get_build', at)).build_issues.issues;
    expect(warning).toMatchObject({
      occurrences: 4,
      screenshot_count: 4,
      screenshots: [
        { name: 'checkout', screenshot_ids: ['co-c', 'co-f'] },
        { name: 'home', screenshot_ids: ['ho-c', 'ho-f'] },
        { name: 'pricing', screenshot_ids: ['pr-c', 'pr-f'] },
      ],
      more_screenshots: 1,
    });
    const known = new Set(ctx.api.screenshots.screenshots.map((s) => s.id));
    for (const entry of warning.screenshots) for (const id of entry.screenshot_ids) expect(known.has(id)).toBe(true);
    // Ids that are all screenshots of the build are the API's own answer and are kept as given.
    expect(renderError.screenshots).toEqual([{ name: 'home', screenshot_ids: ['ho-f'] }]);
    expect(renderError.more_screenshots).toBeUndefined();
  });

  it('says the run recorded none with a count of 0, and asks again on every read', async () => {
    const ctx = setup();
    const clean = await ctx.registry.call('smartui_get_build', at);
    expect(data(clean).build_issues).toEqual({ issue_count: 0, error_issues: 0, warning_issues: 0, issues: [] });
    expect(data(clean).build_issues_unavailable).toBeUndefined();
    expect(text(clean)).not.toContain('The run recorded');
    ctx.api.buildIssues = { total: 1, errorCount: 1, warningCount: 0, issues: [issue()] };
    expect(data(await ctx.registry.call('smartui_get_build', at)).build_issues.issue_count).toBe(1);
    expect(ctx.api.buildIssueReads).toBe(2);
  });

  it('counts the issues it does not show from the build total, not from the page it read', async () => {
    const ctx = setup();
    ctx.api.buildIssues = { total: 80, errorCount: 80, warningCount: 0, issues: Array.from({ length: 50 }, (_, i) => issue({ message: `upload failed ${i}` })) };
    const issues = data(await ctx.registry.call('smartui_get_build', at)).build_issues;
    expect(issues.issues).toHaveLength(20);
    expect(issues.more_build_issues).toBe(60);
  });

  it('cuts a long message short', async () => {
    const ctx = setup();
    ctx.api.buildIssues = { total: 1, errorCount: 1, warningCount: 0, issues: [issue({ message: 'x'.repeat(5000) })] };
    expect(data(await ctx.registry.call('smartui_get_build', at)).build_issues.issues[0].message).toHaveLength(300);
  });

  it('says so when the issues could not be read, without failing the build read', async () => {
    const ctx = setup();
    ctx.api.getBuildIssues = async () => Promise.reject(new Error('boom'));
    const result = await ctx.registry.call('smartui_get_build', at);
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain('The issues of this build could not be read.');
    expect(data(result).build_issues_unavailable).toBe(true);
    expect(data(result).build_issues).toBeUndefined();
  });

  it('stops when the call is cancelled while the issues are read', async () => {
    const ctx = setup();
    ctx.api.getBuildIssues = async () => Promise.reject(new AppError(ErrorCode.Cancelled, 'The call was cancelled by the client.'));
    const result = await ctx.registry.call('smartui_get_build', at);
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('cancelled');
  });
});

describe('the build issues request', () => {
  const client = (fetchImpl: unknown) => new DesSmartUIApi(new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: fetchImpl as typeof fetch, sleep: async () => {} }));

  it('asks for every source, grouped and with a limit, maps SmartUI\'s answer and is not reused', async () => {
    const body = {
      data: {
        buildId: 'b',
        source: 'all',
        view: 'grouped',
        total: 2,
        errorCount: 1,
        warningCount: 1,
        page: 1,
        limit: 20,
        reasonCounts: { UPLOAD_FAILED: 1, UNKNOWN: 1 },
        issues: [
          { stage: 'cli-error', severity: 'error', reason: 'UPLOAD_FAILED', statusCode: '500', message: 'upload failed', trace: 'The upload was refused.', screenshotCount: 2, occurrences: 40, firstSeenAt: '2026-12-07T10:00:00Z', screenshots: [{ screenshotName: 'Home', screenshotId: 'ss-1' }, { screenshotName: 'Cart', screenshotId: null }] },
          { stage: 'render-snapshot-warning', severity: 'warning', reason: 'UNKNOWN', message: 'page was slow', screenshotCount: 0, occurrences: 1, firstSeenAt: '', screenshots: [] },
        ],
      },
    };
    const fetchImpl = vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify(body)));
    const api = client(fetchImpl);
    const first = await api.getBuildIssues('b', 20);
    await api.getBuildIssues('b', 20);
    expect(first).toEqual({
      total: 2,
      errorCount: 1,
      warningCount: 1,
      issues: [
        { type: 'cli-error', severity: 'error', reason: 'UPLOAD_FAILED', statusCode: '500', message: 'upload failed', trace: 'The upload was refused.', firstSeenAt: '2026-12-07T10:00:00Z', screenshotCount: 2, occurrences: 40, screenshots: [{ name: 'Home', id: 'ss-1' }, { name: 'Cart', id: null }] },
        { type: 'render-snapshot-warning', severity: 'warning', reason: 'UNKNOWN', statusCode: null, message: 'page was slow', trace: null, firstSeenAt: null, screenshotCount: 0, occurrences: 1, screenshots: [] },
      ],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const url = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(url.pathname).toBe('/des-smartui/3.0/build/b/errors');
    expect(Object.fromEntries(url.searchParams)).toEqual({ source: 'all', view: 'grouped', limit: '20' });
  });

  it('reads a build with none, and an answer without the grouped data, as no issues', async () => {
    const none = { data: { buildId: 'b', source: 'all', view: 'grouped', total: 0, errorCount: 0, warningCount: 0, page: 1, limit: 20, reasonCounts: {}, issues: [] } };
    for (const body of [none, { total: 0, buildId: 'b', screenshots: null }]) {
      expect(await client(async () => new Response(JSON.stringify(body))).getBuildIssues('b', 20)).toEqual({ total: 0, errorCount: 0, warningCount: 0, issues: [] });
    }
  });
});
