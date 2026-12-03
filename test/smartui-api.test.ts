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
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ Keyword: 'check' });
    expect(projects).toEqual([expect.objectContaining({ id: 'p1', name: 'Checkout' })]);
    expect(JSON.stringify(projects)).not.toContain('secret');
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

  it('does not return a build from another project', async () => {
    const { api } = apiWith(() => json({ data: [{ buildId: 'b1', projectId: 'other' }] }));
    await expect(api.getBuild('p1', 'b1')).resolves.toBeNull();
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
    expect(JSON.parse(String(await api.getArtefact(key)))).toEqual({ baselineDiffs: [{ x: 1, y: 2, width: 3, height: 4 }], capturedDiffs: [] });
    expect(Buffer.from(calls[0]?.url.searchParams.get('path') ?? '', 'base64url').toString()).toBe(key);
    expect(calls[1]?.init?.headers).toBeUndefined();
  });

  it('treats a missing artefact as null', async () => {
    const { api } = apiWith(
      (url) => (url.pathname.endsWith('serve-screenshot') ? new Response(null, { status: 302, headers: { location: 'https://b.s3.amazonaws.com/x' } }) : undefined),
      (url) => (url.hostname === 'b.s3.amazonaws.com' ? new Response('<Error/>', { status: 403 }) : undefined),
    );
    await expect(api.getArtefact('org-1/p/b/diffs/x.json')).resolves.toBeNull();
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

    it('says the build is unknown when the project exists', async () => {
      const { api } = apiWith(
        projects(),
        (url) => (url.pathname === '/smartui/2.0/build/screenshots' ? notFound('Unable to find smartui build associated with project :shop-web', 400) : undefined),
        (url) => (url.pathname === '/des-smartui/3.0/build' ? json({ data: [{ buildId: 'b1' }] }) : undefined),
      );
      await expect(api.getBuildScreenshots('p1', 'placeholder')).rejects.toMatchObject({
        code: 'not_found',
        message: 'Build "placeholder" was not found in this project.',
        hint: expect.stringContaining('smartui_get_build without build_id'),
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
