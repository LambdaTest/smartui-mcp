// Local files, downloads and limits: each case is something that once went past a guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { safeSegment } from '../src/artefacts/file-names.js';
import { CachedArtefactStore } from '../src/artefacts/artefact-store.js';
import { loadConfig } from '../src/config/config.js';
import { ARTEFACT_S3_HOST, ID_PATTERN } from '../src/constants/index.js';
import { ConfigError } from '../src/errors.js';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { LocalFilesService } from '../src/services/local-files.js';
import { data, testContext, text } from './helpers/context.js';
import { BUILD_PREFIX, build, screenshot } from './helpers/fixtures.js';

const temp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `smartui-mcp-${name}-`));

describe('ids used as file names', () => {
  it('never become "." or "..", and an id of only dots is refused as input', () => {
    expect(ID_PATTERN.test('..')).toBe(false);
    expect(ID_PATTERN.test('.')).toBe(false);
    expect(ID_PATTERN.test('01M8XR3X8J.v2')).toBe(true);
    expect(safeSegment('.')).toBe('_.');
    expect(safeSegment('..')).toBe('_..');
    expect(safeSegment('')).toBe('_');
    expect(safeSegment('a.b')).toBe('a.b');
    expect(safeSegment('../../x')).toBe('.._.._x');
  });

  it('cannot make crop removal delete the folder above the crops', async () => {
    const home = temp('home');
    const cropDir = path.join(home, 'crops');
    fs.mkdirSync(path.join(home, 'reviews'), { recursive: true });
    fs.mkdirSync(cropDir);
    fs.writeFileSync(path.join(home, 'reviews', 'keep.json'), '{}');
    await new LocalFilesService({ cropDir, reviewDir: path.join(home, 'reviews'), cacheDir: path.join(home, 'cache') }).removeCrops(['..', '.']);
    expect(fs.existsSync(path.join(home, 'reviews', 'keep.json'))).toBe(true);
    expect(fs.existsSync(cropDir)).toBe(true);
  });
});

describe('SMARTUI_MCP_HOME', () => {
  const load = (home: string) => loadConfig({ env: { SMARTUI_MCP_HOME: home }, homedir: '/home/me' }).homeDir;

  it('expands a leading ~, and refuses a relative path, the root and the home folder itself', () => {
    // A JSON client config does not expand ~; a relative path would land inside the open repository.
    expect(load('~/smartui')).toBe('/home/me/smartui');
    expect(load('/home/me/.smartui-mcp')).toBe('/home/me/.smartui-mcp');
    expect(() => load('smartui-files')).toThrow(ConfigError);
    expect(() => load('./files')).toThrow(/absolute path/);
    expect(() => load('/')).toThrow(/folder of its own/);
    expect(() => load('/home/me')).toThrow(/folder of its own/);
    expect(() => load('~')).toThrow(/folder of its own/);
  });

});

describe('downloads', () => {
  const client = (fetchImpl: typeof fetch) => new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl, sleep: async () => {} });

  it('stop at the limit when the server sends no length, without reading the rest', async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const fetchImpl = vi.fn(async () => new Response(body));
    await expect(client(fetchImpl as unknown as typeof fetch).downloadIfChanged('https://bucket.s3.amazonaws.com/k', null, 4096)).rejects.toThrow('over the 4096 byte limit');
    expect(sent).toBeLessThan(20);
  });

  it('come only from S3 or our own domains', () => {
    for (const host of ['bucket.s3.amazonaws.com', 'bucket.s3.eu-central-1.amazonaws.com', 's3.us-east-1.amazonaws.com', 'bucket.s3-us-west-2.amazonaws.com', 'bucket.s3.dualstack.ap-southeast-2.amazonaws.com', 'bucket.s3-accelerate.amazonaws.com']) {
      expect(ARTEFACT_S3_HOST.test(host), host).toBe(true);
    }
    for (const host of ['s3foo-123.us-east-1.elb.amazonaws.com', 'abc.execute-api.us-east-1.amazonaws.com', 's3.evil.elb.amazonaws.com', 'mys3.amazonaws.com', 's3.amazonaws.com.evil.example']) {
      expect(ARTEFACT_S3_HOST.test(host), host).toBe(false);
    }
  });
});

describe('disk use', () => {
  it('keeps the download cache under its limit while the server runs, not only at the first write', async () => {
    const dir = temp('cache');
    const store = new CachedArtefactStore({ readArtefact: async () => ({ status: 'fresh' as const, bytes: Buffer.alloc(40 * 1024 * 1024), version: null }) }, { dir, maxBytes: 100 * 1024 * 1024 });
    for (let i = 0; i < 6; i++) await store.get(`org-1/p/b/file-${i}.png`, { revision: 'r1', listedAt: Date.now() });
    const total = fs.readdirSync(dir).reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
    expect(total).toBeLessThanOrEqual(140 * 1024 * 1024);
  });

  it('removes the oldest crops past the size limit, keeping the newest and anything an open review needs', async () => {
    const home = temp('crops');
    const cropDir = path.join(home, 'crops');
    for (const [name, age] of [['old', 3], ['mid', 2], ['new', 1]] as const) {
      fs.mkdirSync(path.join(cropDir, name), { recursive: true });
      fs.writeFileSync(path.join(cropDir, name, 'a.png'), Buffer.alloc(1000));
      const when = new Date(Date.now() - age * 60_000);
      fs.utimesSync(path.join(cropDir, name), when, when);
    }
    const report = await new LocalFilesService({ cropDir, reviewDir: path.join(home, 'reviews'), cacheDir: path.join(home, 'cache'), cropsMaxBytes: 2500 }).prune();
    expect(fs.readdirSync(cropDir).sort()).toEqual(['mid', 'new']);
    expect(report.cropFolders).toBe(1);
  });
});

describe('deleting a saved review', () => {
  const BUILD_ID = '6472f03f-0275-4376-abec-2f163e8e23d1';
  const ref = { project_id: 'p', build_id: BUILD_ID };
  async function withFinding(writes: 'confirm' | 'auto' | 'off') {
    const ctx = testContext({ writes });
    const shot = screenshot({ id: 'ss-1', name: 'Home', artefacts: { current: `${BUILD_PREFIX}/base-screenshots/home.png`, baseline: 'org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/base-screenshots/home.png', diff: null, baselineDiff: null } });
    ctx.api.builds.set(BUILD_ID, build({ id: BUILD_ID, name: 'release-42', comparisonStrategy: 'smart-ignore' }));
    ctx.api.screenshots = { build: { id: BUILD_ID, name: 'release-42' }, screenshots: [shot] };
    ctx.api.setJson(`${BUILD_PREFIX}/diffs/ss-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 100, y: 100, width: 200, height: 30 }] });
    const page = (t: string) => ({ version: 1, capture: { rect: { x: 0, y: 0, width: 1280, height: 800 } }, elements: [{ elementId: '/html/body/h1', tagName: 'H1', textContent: t, box: { x: 100, y: 100, width: 200, height: 30 } }] });
    ctx.api.setJson('org-33244476/01M700VD3XV0JH674JMVBE22MS/base-build/elementsData/home.json', page('Old title'));
    ctx.api.setJson(`${BUILD_PREFIX}/elementsData/home.json`, page('New title'));
    const next = await ctx.registry.call('smartui_get_review_next', ref);
    await ctx.registry.call('smartui_get_change_evidence', { ...ref, screenshot_id: 'ss-1' });
    await ctx.registry.call('smartui_submit_review_finding', { ...ref, group_id: data(next).next_group.group_id, verdict: 'bug', description: 'title is wrong' });
    return ctx;
  }

  it('asks first when the review holds findings, and keeps it when declined', async () => {
    const ctx = await withFinding('confirm');
    const asked: string[] = [];
    const declined = await ctx.registry.call('smartui_clean_local_files', ref, { confirm: async (action) => (asked.push(action), 'declined') });
    expect(asked[0]).toContain('Delete the saved review of build "release-42": 1 of 1 change group(s) have findings');
    expect(data(declined).error.code).toBe('not_confirmed');
    expect(fs.existsSync(path.join(ctx.reviewDir, 'p', `${BUILD_ID}.json`))).toBe(true);
    const accepted = await ctx.registry.call('smartui_clean_local_files', ref, { confirm: async () => 'accepted' });
    expect(data(accepted).deleted).toBe(true);
  });

  it('asks in read-only mode too, where the tool is still offered', async () => {
    const ctx = await withFinding('off');
    expect(ctx.registry.list().map((tool) => tool.name)).toContain('smartui_clean_local_files');
    const first = await ctx.registry.call('smartui_clean_local_files', ref);
    expect(data(first).status).toBe('confirmation_required');
    expect(fs.existsSync(path.join(ctx.reviewDir, 'p', `${BUILD_ID}.json`))).toBe(true);
  });

  it('does not ask for a clean-up that keeps open reviews, or for a build with nothing saved', async () => {
    const ctx = await withFinding('confirm');
    let asked = 0;
    const confirm = async () => (asked++, 'declined' as const);
    expect((await ctx.registry.call('smartui_clean_local_files', {}, { confirm })).isError).toBeUndefined();
    expect(text(await ctx.registry.call('smartui_clean_local_files', { project_id: 'p', build_id: 'other-build' }, { confirm }))).toContain('There was no saved review');
    expect(asked).toBe(0);
  });
});
