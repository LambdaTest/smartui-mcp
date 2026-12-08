// smartui_get_build surfaces the CLI run's own errors (GET /build/{id}/errors?source=cli&view=grouped), grouped by issue.
import { describe, expect, it } from 'vitest';
import { data, testContext, text } from './helpers/context.js';
import { build, screenshot } from './helpers/fixtures.js';

const BID = '6472f03f-0275-4376-abec-2f163e8e23d1';

describe('smartui_get_build CLI errors', () => {
  it('groups cli_errors and notes them in the summary', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID, name: 'release-1' }));
    ctx.api.screenshots = { build: { id: BID, name: 'release-1' }, screenshots: [screenshot({ id: 'ss-1', name: 'Home' })] };
    ctx.api.cliErrors = {
      total: 3,
      errorCount: 2,
      warningCount: 1,
      issues: [
        { stage: 'upload', severity: 'error', reason: 'UPLOAD_FAILED', statusCode: '500', message: 'upload failed', occurrences: 2, screenshotCount: 1, screenshots: [{ name: 'Home', id: 'ss-1' }] },
        { stage: 'discovery', severity: 'warning', reason: 'SLOW_PAGE', statusCode: null, message: 'page was slow', occurrences: 1, screenshotCount: 1, screenshots: [{ name: 'Home', id: null }] },
      ],
    };
    const result = await ctx.registry.call('smartui_get_build', { project_id: 'p', build_id: BID });
    expect(text(result)).toContain('2 CLI error(s) and 1 warning(s)');
    const cli = data(result).cli_errors;
    expect(cli).toMatchObject({ total: 3, errors: 2, warnings: 1 });
    expect(cli.issues[0]).toMatchObject({ stage: 'upload', severity: 'error', reason: 'UPLOAD_FAILED', status_code: '500', message: 'upload failed', occurrences: 2, screenshot_count: 1 });
    expect(cli.issues[0].screenshots).toEqual([{ name: 'Home', screenshot_id: 'ss-1' }]);
    expect(cli.issues[1].status_code).toBeUndefined();
    expect(cli.issues[1].screenshots).toEqual([{ name: 'Home', screenshot_id: null }]);
  });

  it('omits cli_errors when the build has none', async () => {
    const ctx = testContext();
    ctx.api.builds.set(BID, build({ id: BID }));
    ctx.api.screenshots = { build: { id: BID, name: '' }, screenshots: [screenshot({ id: 'ss-1' })] };
    const result = await ctx.registry.call('smartui_get_build', { project_id: 'p', build_id: BID });
    expect(data(result).cli_errors).toBeUndefined();
  });
});
