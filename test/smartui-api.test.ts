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
    const projects = await api.listProjects('check');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ Keyword: 'check', sortByLastUpdated: 'desc', limit: 1000, offset: 0 });
    expect(projects).toEqual([expect.objectContaining({ id: 'p1', name: 'Checkout' })]);
    expect(JSON.stringify(projects)).not.toContain('secret');
  });

  it('asks SmartUI for the most recently updated projects and reads every page past its 1000-row cap', async () => {
    const row = (i: number) => ({ projectId: `p${i}`, name: `n${i}`, updateTimestamp: i === 0 ? '0001-01-01T00:00:00Z' : `2026-12-16T10:00:${String(i % 60).padStart(2, '0')}Z` });
    const all = Array.from({ length: 2464 }, (_, i) => row(i));
    const { api, calls } = apiWith((url, init) => {
      if (url.pathname !== '/des-smartui/3.0/project') return undefined;
      const { limit, offset } = JSON.parse(String(init?.body)) as { limit: number; offset: number };
      return json({ data: all.slice(offset, offset + limit), actualProjects: all.length });
    });
    const projects = await api.listProjects();
    expect(calls.map((c) => JSON.parse(String(c.init?.body)))).toEqual([0, 1000, 2000].map((offset) => ({ sortByLastUpdated: 'desc', limit: 1000, offset })));
    expect(projects).toHaveLength(2464);
    expect(projects.map((p) => p.id)).toEqual(all.map((p) => p.projectId));
    expect(projects[1]?.updatedAt).toBe('2026-12-16T10:00:01Z');
    expect(projects[0]?.updatedAt).toBeNull();
  });

  it('stops after a full last page when SmartUI says that was all, and keeps one copy of a project pushed onto the next page', async () => {
    const page = (offset: number) => Array.from({ length: 1000 }, (_, i) => ({ projectId: `p${offset + i}` }));
    const { api, calls } = apiWith((url, init) => {
      if (url.pathname !== '/des-smartui/3.0/project') return undefined;
      const { offset } = JSON.parse(String(init?.body)) as { offset: number };
      // A project is updated while the list is read, which pushes p999 down to head the second page as well.
      return json({ data: offset === 0 ? page(0) : [{ projectId: 'p999' }, ...page(1000).slice(1)], actualProjects: 2000 });
    });
    const projects = await api.listProjects();
    expect(calls).toHaveLength(2);
    expect(projects).toHaveLength(1999);
    expect(new Set(projects.map((p) => p.id)).size).toBe(1999);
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
