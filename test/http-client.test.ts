import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../src/errors.js';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';

const AUTH = basicAuthorization('user', 'key');

function client(fetchImpl: typeof fetch, attempts = 3) {
  return new HttpClient({ baseUrl: 'https://api.example.com/', authorization: () => AUTH, fetchImpl, sleep: async () => {}, attempts });
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('HttpClient.json', () => {
  it('sends Basic auth and the query, and parses JSON', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => json({ ok: true }));
    await expect(client(fetchImpl as typeof fetch).json('GET', '/x', { query: { a: 1, skip: undefined } })).resolves.toEqual({ ok: true });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://api.example.com/x?a=1');
    expect((init?.headers as Record<string, string>).authorization).toBe(AUTH);
  });

  it('maps a failure while reading the body and keeps the write may-have-applied hint', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: () => Promise.reject(new Error('connection reset')) }) as unknown as Response);
    const error = await client(fetchImpl as unknown as typeof fetch).json('POST', '/create/project', { write: true }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: ErrorCode.Upstream, retryable: false });
    expect((error as { hint?: string }).hint).toContain('may have been applied');
  });

  it('maps 401 to an auth error with a hint and does not retry', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('no', { status: 401 }));
    const error = await client(fetchImpl).json('GET', '/x').catch((e: unknown) => e);
    expect(error).toMatchObject({ code: ErrorCode.Auth, status: 401 });
    expect((error as { hint?: string }).hint).toContain('LT_ACCESS_KEY');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('turns network failures into an upstream error after the last attempt', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    await expect(client(fetchImpl, 2).json('GET', '/x')).rejects.toMatchObject({ code: ErrorCode.Upstream });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('artefact downloads', () => {
  it('returns the signed link from the redirect instead of following it', async () => {
    const location = 'https://bucket.s3.amazonaws.com/org-1/p/b/diffs/x.json?X-Amz-Signature=s';
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
    await expect(client(fetchImpl).redirectLocation('/serve', { path: 'abc' })).resolves.toBe(location);
    expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('refuses a redirect to an unexpected host', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x' } }));
    await expect(client(fetchImpl).redirectLocation('/serve', {})).rejects.toThrow('unexpected host');
  });

  it('refuses a host on AWS that is not S3', async () => {
    for (const location of ['https://abc.execute-api.us-east-1.amazonaws.com/x', 'https://evil.elb.amazonaws.com/x', 'https://s3.amazonaws.com.evil.example/x']) {
      const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
      await expect(client(fetchImpl).redirectLocation('/serve', {})).rejects.toThrow('unexpected host');
    }
  });

  it('accepts the S3 host shapes signed links use', async () => {
    for (const location of ['https://bucket.s3.amazonaws.com/k', 'https://bucket.s3.eu-central-1.amazonaws.com/k', 'https://s3.us-east-1.amazonaws.com/bucket/k', 'https://bucket.s3.dualstack.us-east-1.amazonaws.com/k']) {
      const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location } }));
      await expect(client(fetchImpl).redirectLocation('/serve', {})).resolves.toBe(location);
    }
  });

  it('downloads a signed link without sending our credentials', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{"a":1}'));
    const download = await client(fetchImpl as typeof fetch).downloadIfChanged('https://bucket.s3.amazonaws.com/k?sig=1', null);
    expect(download?.bytes.toString()).toBe('{"a":1}');
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toBeUndefined();
  });

  it('asks for a file only if it changed when the caller holds a version, and gives the new version back', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      (init?.headers as Record<string, string> | undefined)?.['if-none-match'] === '"v2"' ? new Response(null, { status: 304 }) : new Response('new bytes', { headers: { etag: '"v2"' } }),
    );
    const http = client(fetchImpl as typeof fetch);
    const changed = await http.downloadIfChanged('https://bucket.s3.amazonaws.com/k?sig=1', '"v1"');
    expect(changed).toEqual({ bytes: Buffer.from('new bytes'), version: '"v2"' });
    expect(fetchImpl.mock.calls[0]?.[1]?.headers).toEqual({ 'if-none-match': '"v1"' });
    await expect(http.downloadIfChanged('https://bucket.s3.amazonaws.com/k?sig=1', '"v2"')).resolves.toBeNull();
  });

  it('enforces the size limit', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('x'.repeat(20)));
    await expect(client(fetchImpl).downloadIfChanged('https://bucket.s3.amazonaws.com/k', null, 10)).rejects.toThrow('limit');
  });
});
