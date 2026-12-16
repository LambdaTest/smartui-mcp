import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { DesSmartUIApi } from '../src/smartui/smartui-api.js';
import { BUILD_PREFIX, smartIgnoreScreenshotDto } from './helpers/fixtures.js';

type Route = (url: URL, init: RequestInit | undefined) => Response | undefined;

function apiWith(...routes: Route[]) {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    for (const route of routes) {
      const response = route(url, init);
      if (response) return response;
    }
    return new Response('not found', { status: 404 });
  });
  const http = new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl, sleep: async () => {} });
  return { api: new DesSmartUIApi(http), calls };
}

const json = (body: unknown) => new Response(JSON.stringify(body));

describe('DesSmartUIApi', () => {
  it('lists projects with the search as Keyword and drops tokens', async () => {
    const { api, calls } = apiWith((url) =>
      url.pathname === '/des-smartui/3.0/project' ? json({ data: [{ projectId: 'p1', name: 'Checkout', projectToken: 'secret' }] }) : undefined,
    );
    const list = await api.listProjects('check');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ Keyword: 'check', sortByLastUpdated: 'desc', limit: 1000, offset: 0 });
    expect(list).toEqual({ projects: [expect.objectContaining({ id: 'p1', name: 'Checkout' })], complete: true, totalInAccount: null });
    expect(JSON.stringify(list)).not.toContain('secret');
  });

  describe('the project list walk', () => {
    type Row = { projectId: string; updateTimestamp: string };
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 16, 0, minute)).toISOString().replace('.000', '');
    // n projects, the first updated most recently, as DES sorts them.
    const rows = (n: number, from = 0): Row[] => Array.from({ length: n }, (_, i) => ({ projectId: `p${from + i}`, updateTimestamp: at(100_000 - from - i) }));
    // A DES that pages `all` as asked; reply can change the answer for one request, before() runs ahead of each.
    function des(all: Row[], options: { counted?: (all: Row[]) => number; reply?: (offset: number, n: number) => Response | undefined; before?: (n: number) => void; clock?: { ms: number } } = {}) {
      const offsets: number[] = [];
      const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const { offset, limit } = JSON.parse(String(init?.body)) as { offset: number; limit: number };
        options.before?.(offsets.length);
        offsets.push(offset);
        const replaced = options.reply?.(offset, offsets.length - 1);
        if (replaced) return replaced;
        return json({ data: all.slice(offset, offset + limit), actualProjects: options.counted ? options.counted(all) : all.length });
      });
      const http = new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl, sleep: async () => {} });
      const clock = options.clock;
      return { api: new DesSmartUIApi(http, clock ? () => clock.ms : Date.now), offsets };
    }

    it('asks for the most recently updated projects, reads every page past the 1000-row cap, then the first again', async () => {
      const all = rows(2464);
      all[5] = { projectId: 'p5', updateTimestamp: '0001-01-01T00:00:00Z' };
      const { api, offsets } = des(all);
      const list = await api.listProjects();
      expect(offsets).toEqual([0, 1000, 2000, 0]);
      expect(list).toMatchObject({ complete: true, totalInAccount: 2464 });
      expect(list.projects).toHaveLength(2464);
      expect(list.projects[0]).toMatchObject({ id: 'p0', updatedAt: at(100_000) });
      // A project with no date goes last.
      expect(list.projects.at(-1)).toMatchObject({ id: 'p5', updatedAt: null });
    });

    it('keeps a project updated during the walk, found by reading the first page again', async () => {
      const all = rows(2000);
      // After the first page is read, p1500 gets a build: it moves to the top and p0..p999 shift down one place.
      const { api, offsets } = des(all, {
        before: (n) => {
          if (n !== 1) return;
          const [moved] = all.splice(1500, 1);
          all.unshift({ ...moved!, updateTimestamp: at(200_000) });
        },
      });
      const list = await api.listProjects();
      expect(offsets).toEqual([0, 1000, 0]);
      expect(list.complete).toBe(true);
      expect(list.projects).toHaveLength(2000);
      expect(new Set(list.projects.map((p) => p.id)).size).toBe(2000);
      expect(list.projects[0]).toMatchObject({ id: 'p1500', updatedAt: at(200_000) });
    });

    it('reads on when a failed count makes DES give the page length as the total', async () => {
      const { api, offsets } = des(rows(1500), { counted: () => 1000 });
      const list = await api.listProjects();
      expect(offsets).toEqual([0, 1000, 0]);
      expect(list).toMatchObject({ complete: true, totalInAccount: null });
      expect(list.projects).toHaveLength(1500);
    });

    it('keeps the pages already read when a later one fails, and says the list is incomplete', async () => {
      // The legacy path panics on an offset past the end, which drops the connection; a 500 or a timeout is the same here.
      const { api } = des(rows(3000), { reply: (offset) => (offset === 2000 ? new Response('upstream connect error', { status: 502 }) : undefined) });
      const list = await api.listProjects();
      expect(list).toMatchObject({ complete: false, totalInAccount: 3000 });
      expect(list.projects).toHaveLength(2000);
    });

    it('fails only when the first page fails', async () => {
      const { api } = des(rows(10), { reply: () => new Response('down', { status: 500 }) });
      await expect(api.listProjects()).rejects.toMatchObject({ status: 500 });
    });

    it('stops at the page cap and says the list is incomplete', async () => {
      const { api, offsets } = des(rows(12_000));
      const list = await api.listProjects();
      expect(offsets).toEqual([...Array.from({ length: 10 }, (_, i) => i * 1000), 0]);
      expect(list).toMatchObject({ complete: false, totalInAccount: 12_000 });
      expect(list.projects).toHaveLength(10_000);
    });

    it('stops when the time budget runs out and says the list is incomplete', async () => {
      const clock = { ms: 0 };
      // Every page takes 15 s, so the budget of 40 s is gone after three of them.
      const { api, offsets } = des(rows(5000), { clock, before: () => void (clock.ms += 15_000) });
      const list = await api.listProjects();
      expect(offsets).toEqual([0, 1000, 2000]);
      expect(list).toMatchObject({ complete: false, totalInAccount: 5000 });
      expect(list.projects).toHaveLength(3000);
    });
  });

  it('takes the latest build from the newest-created list, not latestBuild=true', async () => {
    const { api, calls } = apiWith((url) =>
      url.pathname === '/des-smartui/3.0/build' ? json({ data: [{ buildId: 'b15', buildNumber: 15, createTimestamp: '2026-11-13T07:35:44Z' }] }) : undefined,
    );
    const build = await api.getLatestBuild('p1');
    expect(build).toMatchObject({ id: 'b15', number: 15, createdAt: '2026-11-13T07:35:44Z' });
    expect(calls[0]?.url.searchParams.get('limit')).toBe('1');
    expect(calls[0]?.url.searchParams.has('latestBuild')).toBe(false);
  });

  it('returns null for a project with no builds', async () => {
    const { api } = apiWith(() => json({ data: [] }));
    await expect(api.getLatestBuild('p1')).resolves.toBeNull();
  });

  it('maps build screenshots, including the Smart Ignore comparison id', async () => {
    const { api } = apiWith((url) =>
      url.pathname === '/smartui/2.0/build/screenshots' ? json({ screenshots: [smartIgnoreScreenshotDto()], build: { build_id: 'b1', name: 'B' } }) : undefined,
    );
    const result = await api.getBuildScreenshots('p1', 'b1');
    expect(result.screenshots[0]?.comparisonId).toBe('0e20ae12-6500-4c24-a775-813cd23dc5aa');
  });

  it('fetches an artefact through serve-screenshot and the signed link', async () => {
    const key = `${BUILD_PREFIX}/diffs/ss-1.json`;
    const signed = 'https://bucket.s3.amazonaws.com/diffs/ss-1.json?X-Amz-Signature=s';
    const { api, calls } = apiWith(
      (url) => (url.pathname === '/des-smartui/3.0/serve-screenshot' ? new Response(null, { status: 302, headers: { location: signed } }) : undefined),
      (url) => (url.hostname === 'bucket.s3.amazonaws.com' ? json({ baselineDiffs: [{ x: 1, y: 2, width: 3, height: 4 }], capturedDiffs: [] }) : undefined),
    );
    const read = await api.readArtefact(key, null);
    expect(read.status === 'fresh' && JSON.parse(String(read.bytes))).toEqual({ baselineDiffs: [{ x: 1, y: 2, width: 3, height: 4 }], capturedDiffs: [] });
    expect(Buffer.from(calls[0]?.url.searchParams.get('path') ?? '', 'base64url').toString()).toBe(key);
    expect(calls[1]?.init?.headers).toBeUndefined();
  });

  it('treats a missing artefact as null', async () => {
    const { api } = apiWith(
      (url) => (url.pathname.endsWith('serve-screenshot') ? new Response(null, { status: 302, headers: { location: 'https://b.s3.amazonaws.com/x' } }) : undefined),
      (url) => (url.hostname === 'b.s3.amazonaws.com' ? new Response('<Error/>', { status: 403 }) : undefined),
    );
    await expect(api.readArtefact('org-1/p/b/diffs/x.json', null)).resolves.toEqual({ status: 'missing' });
  });

  describe('a wrong project or build id', () => {
    const notFound = (message: string, status: number) => new Response(JSON.stringify({ message }), { status });
    const projects = (...names: string[]) => (url: URL) =>
      url.pathname === '/des-smartui/3.0/project' ? json({ data: names.map((name) => ({ projectId: `id-of-${name}`, name })) }) : undefined;

    it('says a project name was sent as the id, and gives the id', async () => {
      const { api } = apiWith(projects('shop-web', 'shop-web-old'), () => notFound('Unable to find project info', 404));
      await expect(api.getLatestBuild('shop-web')).rejects.toMatchObject({
        code: 'invalid_input',
        message: '"shop-web" is a project name, not a project_id.',
        hint: 'Call again with project_id "id-of-shop-web".',
      });
    });

    it('says the project is unknown when it is neither an id nor a name', async () => {
      const { api } = apiWith(projects('other'), () => notFound('smartui project not found for specified input', 400));
      await expect(api.getBuildScreenshots('nope', 'b1')).rejects.toMatchObject({ code: 'not_found', message: 'Project "nope" was not found.' });
    });

    it('leaves other failures as they are', async () => {
      const { api } = apiWith(() => notFound('offset must be a number', 400));
      await expect(api.getBuildScreenshots('p1', 'b1')).rejects.toMatchObject({ code: 'upstream', message: expect.stringContaining('offset must be a number') });
    });
  });
});
