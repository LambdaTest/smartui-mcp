import { describe, expect, it, vi } from 'vitest';
import { ConfigError } from '../src/errors.js';
import { loadConfig } from '../src/config/config.js';
import type { PageElement } from '../src/domain/elements.js';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { data, testContext, text } from './helpers/context.js';
import { build, screenshot } from './helpers/fixtures.js';

const PROJECT = '01M8XDDK5G62W9B75H12XGGWXP';
const line = (n: number, value: string, y: number): PageElement => ({
  elementId: `/pdf/text[${n}]`, tag: 'text', attrId: null, classes: [], text: value, box: { x: 100, y, width: 400, height: 40 }, styles: {}, state: '',
});

function withPdf() {
  const ctx = testContext();
  ctx.api.builds.set('b-214', build({ category: 'omni' }));
  const page = (n: number, status: 'changes_found' | 'approved') =>
    screenshot({
      id: `page-${n}`,
      name: `statement.pdf#${n}`,
      browser: 'statement.pdf',
      status,
      document: { name: 'statement.pdf', page: n },
      artefacts: {
        current: `${PROJECT}/b-214/base-screenshots/cur-${n}.png`,
        baseline: `${PROJECT}/base-b/base-screenshots/old-${n}.png`,
        diff: `org-7/${PROJECT}/b-214/compared-screenshots/cmp-${n}.png`,
        baselineDiff: null,
      },
    });
  ctx.api.screenshots = { build: { id: 'b-214', name: 'pdf-changes' }, screenshots: [page(1, 'changes_found'), page(2, 'changes_found'), page(3, 'approved'), screenshot({ id: 'web-1' })] };
  ctx.api.mappings = [1, 2, 3].map((n) => ({
    browser: 'default', resolution: 'default', page: n, documentId: 'doc-1', totalPages: 3, ignoreTypes: [], currentScreenshotId: `page-${n}`, baselineScreenshotId: `old-${n}`, regions: [],
  }));
  ctx.api.setJson(`org-7/${PROJECT}/b-214/diffs/page-1.json`, { baselineDiffs: [], capturedDiffs: [{ x: 100, y: 100, width: 400, height: 40 }] });
  ctx.api.setJson(`org-7/${PROJECT}/b-214/base-screenshots/doc-1.png`, { 1: [line(1, 'Balance due: $870.00', 100)] });
  ctx.api.setJson(`org-7/${PROJECT}/base-b/base-screenshots/doc-1.png`, { 1: [line(1, 'Balance due: $350.00', 100)] });
  ctx.api.setJson(`${PROJECT}/b-214/base-screenshots/cur-1.png`, {});
  return ctx;
}

const target = { project_id: 'p', build_id: 'b-214' };

describe('PDF pages through the tools', () => {
  it('lists the pages of one document with their page numbers', async () => {
    const { registry } = withPdf();
    const result = await registry.call('smartui_list_screenshots', { ...target, document: 'statement.pdf' });
    expect(data(result).screenshots.map((s: { page: number; document: string }) => [s.document, s.page])).toEqual([
      ['statement.pdf', 1],
      ['statement.pdf', 2],
      ['statement.pdf', 3],
    ]);
  });

  it('explains a page change from the text of the two PDFs', async () => {
    const { registry } = withPdf();
    const result = await registry.call('smartui_get_dom_changes', { ...target, screenshot_id: 'page-1' });
    expect(text(result)).toContain('statement.pdf#1 (page 1): page changes explain 1 of 1 area(s).');
    expect(data(result).areas[0].dom.changes).toEqual([
      expect.objectContaining({ kind: 'text', before: 'Balance due: $350.00', after: 'Balance due: $870.00', label: 'dynamic_candidate' }),
    ]);
  });

  it('saves a layout region on a PDF page', async () => {
    const { registry, api } = withPdf();
    const result = await registry.call('smartui_edit_region', { action: 'add', ...target, screenshot_id: 'page-1', region_type: 'layout', x: 100, y: 100, width: 400, height: 40 });
    expect(result.isError).toBeFalsy();
    expect(api.savedRegions[0]!.regions[0]).toMatchObject({ type: 'layout' });
    expect(text(result)).toContain('added layout region');
  });

  it('saves a region on every page of the document when asked', async () => {
    const { registry, api } = withPdf();
    await registry.call('smartui_edit_region', { action: 'add', ...target, screenshot_id: 'page-1', region_type: 'ignore', x: 100, y: 100, width: 400, height: 40, all_pages: true });
    expect(api.savedRegions[0]).toMatchObject({
      document: { name: 'statement.pdf', id: 'doc-1', page: 1, totalPages: 3, allPages: true, baselineBuildId: 'b-213' },
      regions: [expect.objectContaining({ applyToAll: true })],
    });
  });

  it('says how many pages an anchored region reached', async () => {
    const { registry, api } = withPdf();
    api.anchorReport = { applied: 1, total: 3, message: 'Applied to 1 of 3 pages' };
    const result = await registry.call('smartui_edit_region', { action: 'add', ...target, screenshot_id: 'page-1', region_type: 'ignore', element_id: '/pdf/text[1]', all_pages: true });
    expect(text(result)).toContain('SmartUI applied it to 1 of 3 page(s) or variant(s).');
    expect(data(result)).toMatchObject({ anchored: true, applied_to: { applied: 1, total: 3 } });
  });

  it('keeps a region on its own page by default, and refuses all_pages on a web screenshot', async () => {
    const { registry, api } = withPdf();
    await registry.call('smartui_edit_region', { action: 'add', ...target, screenshot_id: 'page-1', region_type: 'ignore', x: 100, y: 100, width: 400, height: 40 });
    expect(api.savedRegions[0]).toMatchObject({ document: { allPages: false }, regions: [expect.objectContaining({ applyToAll: false })] });
    api.mappings.push({ browser: 'chrome', resolution: '1366', page: null, documentId: null, totalPages: 0, ignoreTypes: [], currentScreenshotId: 'web-1', baselineScreenshotId: null, regions: [] });
    api.setJson(screenshot().artefacts.current!, {});
    const web = await registry.call('smartui_edit_region', { action: 'add', ...target, screenshot_id: 'web-1', region_type: 'ignore', x: 1, y: 1, width: 12, height: 12, all_pages: true });
    expect(text(web)).toContain('all_pages applies to PDF pages only');
  });

  it('approves every open page of one document and nothing else', async () => {
    const { registry, api } = withPdf();
    const result = await registry.call('smartui_set_screenshot_status', { decision: 'approve', ...target, document: 'statement.pdf' });
    expect(api.updates[0]?.screenshotIds).toEqual(['page-1', 'page-2']);
    expect(data(result).changed).toHaveLength(2);
    expect((await registry.call('smartui_set_screenshot_status', { decision: 'approve', ...target, document: 'other.pdf' })).isError).toBe(true);
  });
});

describe('document region requests', () => {
  const send = async (allPages: boolean) => {
    const calls: RequestInit[] = [];
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response('{}');
    });
    const api = new DesSmartUIApi(new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl, sleep: async () => {} }));
    await api.saveRegions({
      projectId: 'p', projectCategory: 'omni', buildId: 'b', screenshotName: 'statement.pdf#2', resolution: 'default', browser: 'default',
      currentScreenshotId: 'cur', baselineScreenshotId: 'old', regions: [{ x: 1 }], propagateDeletions: false,
      document: { name: 'statement.pdf', id: 'doc-1', page: 2, totalPages: 3, allPages, baselineBuildId: 'base' },
    });
    return JSON.parse(String(calls[0]?.body));
  };

  it('names the page and its screenshot pair for one page', async () => {
    expect(await send(false)).toEqual({
      projectId: 'p', projectCategory: 'omni', buildId: 'b', rectangles: [{ x: 1 }], screenshotName: 'statement.pdf', documentName: 'statement.pdf',
      documentId: 'doc-1', documentPageNumber: '2', totalPages: 3, applyToAllPages: false, baselineBuildId: 'base',
      tobeComparedScreenshotids: [{ configuration: '2', tobeComparedScreenshotId: 'cur', baselineScreenshotId: 'old' }],
    });
  });

  it('sends no pair for every page', async () => {
    const body = await send(true);
    expect(body.applyToAllPages).toBe(true);
    expect(body).not.toHaveProperty('tobeComparedScreenshotids');
  });
});

describe('SMARTUI_API_URL', () => {
  const load = (url: string) => loadConfig({ env: { SMARTUI_API_URL: url }, homedir: '/home/me' });

  it('points the server at an internal environment, and refuses a host credentials should never be sent to', () => {
    expect(load('https://api-color-threshold-dev.lambdatestinternal.com/').apiBaseUrl).toBe('https://api-color-threshold-dev.lambdatestinternal.com');
    expect(() => load('https://api.lambdatest.com.evil.example')).toThrow(ConfigError);
    expect(() => load('http://api.lambdatest.com')).toThrow(ConfigError);
    expect(() => load('not a url')).toThrow(ConfigError);
  });

});
