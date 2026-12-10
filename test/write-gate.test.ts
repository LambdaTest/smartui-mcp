import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import type { WriteMode } from '../src/constants/index.js';
import { createMcpServer, environmentGuidance } from '../src/mcp/server.js';
import { CONFIRMATION_TTL_MS } from '../src/mcp/write-gate.js';
import { allTools } from '../src/tools/index.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
const WRITE_TOOLS = ['smartui_ai_summary_action', 'smartui_create_project', 'smartui_edit_region', 'smartui_run_ai_diff', 'smartui_set_screenshot_status'];
const ref = { project_id: 'p', build_id: BUILD_ID, screenshot_id: 'ss-1' };
const region = { ...ref, region_type: 'ignore', x: 100, y: 100, width: 400, height: 30 };
const approve = { project_id: 'p', build_id: BUILD_ID, screenshot_ids: ['ss-1'] };

function setup(writes: WriteMode, now?: () => number) {
  const ctx = testContext({ writes, ...(now ? { now } : {}) });
  const shot = screenshot({ id: 'ss-1', name: 'Account', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/account.png`, baseline: null, diff: null, baselineDiff: null } });
  ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, name: 'release-42', comparisonStrategy: 'p2p' }));
  ctx.api.screenshots = { build: { id: BUILD_ID, name: 'release-42' }, screenshots: [shot] };
  ctx.api.mappings = [{ browser: 'chrome', resolution: '1366', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'ss-1', baselineScreenshotId: 'base-1', regions: [] }];
  ctx.api.setJson(shot.artefacts.current!, {});
  return ctx;
}

describe('which tools change the account', () => {
  it('are exactly the ones that are gated; review progress and local files are not', () => {
    expect(allTools.filter((tool) => tool.write && !tool.write.local).map((tool) => tool.name).sort()).toEqual(WRITE_TOOLS);
    expect(allTools.filter((tool) => tool.write?.local).map((tool) => tool.name).sort()).toEqual(['smartui_clean_local_files', 'smartui_get_review_next']);
  });
});

describe('confirm mode, with a client that can ask the user', () => {
  it('asks in words a person can agree to, and changes nothing until they accept', async () => {
    const ctx = setup('confirm');
    const asked: string[] = [];
    const declined = await ctx.registry.call('smartui_set_screenshot_status', { decision: 'approve', ...approve }, { confirm: async (action) => (asked.push(action), 'declined') });
    expect(asked[0]).toBe('Approve 1 screenshot(s) (the screenshots named). Their changes are accepted. Build: "release-42". Screenshots: "Account" (chrome 1366).');
    expect(declined.isError).toBe(true);
    expect(data(declined).error).toMatchObject({ code: 'not_confirmed', hint: expect.stringContaining('SMARTUI_MCP_WRITES') });
    expect(ctx.api.updates).toEqual([]);

    const accepted = await ctx.registry.call('smartui_set_screenshot_status', { decision: 'approve', ...approve }, { confirm: async () => 'accepted' });
    expect(accepted.isError).toBeUndefined();
    expect(ctx.api.updates).toHaveLength(1);
  });

  it('cannot be passed with a confirmation_id instead of the user', async () => {
    const ctx = setup('confirm');
    const first = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    const result = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region, confirmation_id: data(first).confirmation_id }, { confirm: async () => 'declined' });
    expect(data(result).error.code).toBe('not_confirmed');
    expect(ctx.api.savedRegions).toEqual([]);
  });

  it('says what a region does before saving it', async () => {
    const ctx = setup('confirm');
    const asked: string[] = [];
    await ctx.registry.call('smartui_edit_region', { action: 'add', ...region }, { confirm: async (action) => (asked.push(action), 'accepted') });
    expect(asked[0]).toBe('Add an ignore region to "Account" (chrome 1366), at x 100, y 100, 400x30 pixels. Changes inside it are no longer compared, in this build and later ones.');
    expect(ctx.api.savedRegions).toHaveLength(1);
  });

  it('says what an ignore-colours or floating region does before saving it', async () => {
    const ctx = setup('confirm');
    const asked: string[] = [];
    const confirm = async (action: string) => (asked.push(action), 'accepted' as const);
    await ctx.registry.call('smartui_edit_region', { action: 'add', ...region, region_type: 'ignore_colors' }, { confirm });
    await ctx.registry.call('smartui_edit_region', { action: 'add', ...region, region_type: 'floating', y: 300, float_by: 12 }, { confirm });
    expect(asked[0]).toBe('Add an ignore-colours region to "Account" (chrome 1366), at x 100, y 100, 400x30 pixels. Colour-only changes inside it are no longer flagged; changes of text, shape or position still are.');
    expect(asked[1]).toContain('with the content allowed to move up to 12 pixels in any direction. The content inside it may move within it without being flagged');
  });

  it('reports a wrong input, or a change that would be refused, instead of asking about it', async () => {
    const ctx = setup('confirm');
    let asked = 0;
    const confirm = async () => (asked++, 'accepted' as const);
    const result = await ctx.registry.call('smartui_set_screenshot_status', { decision: 'approve', ...approve, build_id: '00000000-0000-4000-8000-000000000000' }, { confirm });
    expect(data(result).error.code).toBe('not_found');
    // A screenshot that already has select regions takes no ignore region; that is known before anyone is asked.
    ctx.api.mappings[0]!.regions = [{ id: 'r-select-1', type: 'select', rect: { x: 0, y: 0, width: 200, height: 100 }, raw: { id: 'r-select-1' } }] as never;
    const refused = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region }, { confirm });
    expect(text(refused)).toContain('either ignore or select regions');
    expect(asked).toBe(0);
    const noAsk = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(data(noAsk).confirmation_id).toBeUndefined();
    expect(data(noAsk).error.code).toBe('invalid_input');
    expect(ctx.api.savedRegions).toEqual([]);
  });
});

describe('confirm mode, with a client that cannot ask', () => {
  it('changes nothing on the first call and runs on a second call with the id', async () => {
    const ctx = setup('confirm');
    const first = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(first.isError).toBeUndefined();
    expect(data(first)).toMatchObject({ status: 'confirmation_required', action: expect.stringContaining('"Account" (chrome 1366)'), expires_in_seconds: 600 });
    expect(text(first)).toContain("Nothing was changed yet: this needs the user's confirmation.");
    expect(ctx.api.savedRegions).toEqual([]);

    const second = await ctx.registry.call('smartui_edit_region', { action: 'add', ...region, confirmation_id: data(first).confirmation_id });
    expect(second.isError).toBeUndefined();
    expect(ctx.api.savedRegions).toHaveLength(1);
  });

  it('accepts an id once, only for the input it was issued for, and only for ten minutes', async () => {
    let clock = 0;
    const ctx = setup('confirm', () => clock);
    const issue = async () => data(await ctx.registry.call('smartui_edit_region', { action: 'add', ...region })).confirmation_id as string;
    const refused = async (input: Record<string, unknown>) => data(await ctx.registry.call('smartui_edit_region', { action: 'add', ...input })).error?.code;

    expect(await refused({ ...region, width: 4000, confirmation_id: await issue() })).toBe('not_confirmed');
    expect(await refused({ ...region, confirmation_id: 'confirm-000000000000' })).toBe('not_confirmed');

    const stale = await issue();
    clock += CONFIRMATION_TTL_MS + 1;
    expect(await refused({ ...region, confirmation_id: stale })).toBe('not_confirmed');

    const id = await issue();
    expect(await refused({ ...region, confirmation_id: id })).toBeUndefined();
    expect(await refused({ ...region, confirmation_id: id })).toBe('not_confirmed');
    expect(ctx.api.savedRegions).toHaveLength(1);
  });

  it('leaves reads and review progress alone', async () => {
    const ctx = setup('confirm');
    const result = await ctx.registry.call('smartui_get_screenshot_regions', ref);
    expect(data(result).status).toBeUndefined();
    expect(data(result).regions).toEqual([]);
  });
});

describe('the other modes', () => {
  it('auto runs a change on the call and offers no confirmation_id', async () => {
    const ctx = setup('auto');
    await ctx.registry.call('smartui_edit_region', { action: 'add', ...region });
    expect(ctx.api.savedRegions).toHaveLength(1);
    const schema = ctx.registry.list().find((tool) => tool.name === 'smartui_edit_region')?.inputSchema as { properties: Record<string, unknown> };
    expect(schema.properties['confirmation_id']).toBeUndefined();
    expect((await ctx.registry.call('smartui_edit_region', { action: 'add', ...region, confirmation_id: 'x' })).isError).toBe(true);
  });

  it('confirm offers confirmation_id on the tools that change the account, and nowhere else', () => {
    const withId = setup('confirm').registry.list().filter((tool) => 'confirmation_id' in (tool.inputSchema as { properties: Record<string, unknown> }).properties).map((tool) => tool.name);
    expect(withId.sort()).toEqual(['smartui_clean_local_files', 'smartui_get_review_next', ...WRITE_TOOLS].sort());
  });

  it('off lists no tool that changes the account, and says so when one is called anyway', async () => {
    const ctx = setup('off');
    const names = ctx.registry.list().map((tool) => tool.name);
    expect(names.filter((name) => WRITE_TOOLS.includes(name))).toEqual([]);
    expect(names).toHaveLength(allTools.length - WRITE_TOOLS.length);
    const result = await ctx.registry.call('smartui_set_screenshot_status', { decision: 'approve', ...approve });
    expect(data(result).error).toMatchObject({ code: 'writes_off', hint: expect.stringContaining('SMARTUI_MCP_WRITES') });
    expect(ctx.api.updates).toEqual([]);
  });
});

describe('through a real MCP session', () => {
  async function session(writes: WriteMode, answer?: 'accept' | 'decline' | 'cancel') {
    const ctx = setup(writes);
    const server = createMcpServer(ctx.registry, '0.0.0', 'never', undefined, writes);
    const client = new Client({ name: 'test-client', version: '1' }, { capabilities: answer ? { elicitation: {} } : {} });
    const questions: string[] = [];
    if (answer) {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        questions.push(request.params.message);
        return { action: answer };
      });
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return { ctx, client, questions };
  }

  it('puts the question to the user and saves only when they accept', async () => {
    const yes = await session('confirm', 'accept');
    const saved = await yes.client.callTool({ name: 'smartui_edit_region', arguments: { action: 'add', ...region } });
    expect(yes.questions).toEqual([expect.stringMatching(/^SmartUI: Add an ignore region to "Account" \(chrome 1366\).* Allow this\?$/)]);
    expect(saved.isError).toBeFalsy();
    expect(yes.ctx.api.savedRegions).toHaveLength(1);

    for (const answer of ['decline', 'cancel'] as const) {
      const no = await session('confirm', answer);
      const refused = await no.client.callTool({ name: 'smartui_edit_region', arguments: { action: 'add', ...region } });
      expect(refused.isError).toBe(true);
      expect(no.ctx.api.savedRegions).toEqual([]);
    }
  });

  it('falls back to a second call for a client that cannot be asked', async () => {
    const { ctx, client } = await session('confirm');
    const first = await client.callTool({ name: 'smartui_edit_region', arguments: { action: 'add', ...region } });
    const id = (first.structuredContent as { confirmation_id: string }).confirmation_id;
    expect(ctx.api.savedRegions).toEqual([]);
    await client.callTool({ name: 'smartui_edit_region', arguments: { action: 'add', ...region, confirmation_id: id } });
    expect(ctx.api.savedRegions).toHaveLength(1);
  });

  it('tells the agent the mode and how the user changes it, so it can answer when asked', async () => {
    const confirm = (await session('confirm')).client.getInstructions() ?? '';
    expect(confirm).toContain("need the user's confirmation (SMARTUI_MCP_WRITES=confirm)");
    expect(confirm).toContain('env block of this server in their MCP client config');
    expect(confirm).toContain('auto makes changes without asking');
    expect(confirm).toContain('no tool call or project file can change it');
    expect((await session('auto')).client.getInstructions()).toContain('run as soon as they are called (SMARTUI_MCP_WRITES=auto)');
    expect((await session('off')).client.getInstructions()).toContain('This server is read-only (SMARTUI_MCP_WRITES=off)');
  });
});

describe('which environment the agent is told it reached', () => {
  it('is not mentioned at all on production, the only environment a user sees', async () => {
    expect(environmentGuidance('prod', 'https://api.lambdatest.com')).toBe('');
    const ctx = testContext();
    const server = createMcpServer(ctx.registry, '0.0.0', 'never', undefined, 'confirm');
    const client = new Client({ name: 'test-client', version: '1' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    expect(client.getInstructions()).not.toMatch(/stage|environment|SMARTUI_ENV|SMARTUI_API_URL|production/i);
  });

  it('names stage or a dev host, and says it is not production', () => {
    expect(environmentGuidance('stage', 'https://stage-api.lambdatestinternal.com')).toContain('the SmartUI stage environment (SMARTUI_ENV=stage), not production');
    expect(environmentGuidance('prod', 'https://api-x-dev.lambdatestinternal.com')).toContain('connected to api-x-dev.lambdatestinternal.com (SMARTUI_API_URL), not production');
  });

  it('says how the user changes it and that a tool cannot', () => {
    const text = environmentGuidance('stage', 'https://stage-api.lambdatestinternal.com');
    expect(text).toContain("env block of this server in the user's MCP client config");
    expect(text).toContain('no tool can switch it');
    expect(text).toContain('adds this server twice under different names');
  });
});

