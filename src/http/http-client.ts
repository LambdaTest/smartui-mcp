import { ARTEFACT_HOST_SUFFIXES, ARTEFACT_S3_HOST, HTTP } from '../constants/index.js';
import { ApiError, AppError, ErrorCode } from '../errors.js';
import { silentLogger, type Logger } from '../logging/logger.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT';
export type Query = Record<string, string | number | boolean | undefined>;
type RedirectMode = 'follow' | 'manual';

export interface HttpClientOptions {
  baseUrl: string;
  authorization: () => string;
  log?: Logger;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  attempts?: number;
  backoffMs?: number;
}

export interface RequestOptions {
  query?: Query;
  // Base64 values sent without percent-encoding, for endpoints that decode the raw query string.
  base64Query?: Record<string, string>;
  body?: unknown;
}

export class HttpClient {
  private readonly baseUrl: string;
  private readonly authorization: () => string;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly backoffMs: number;

  constructor(options: HttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.authorization = options.authorization;
    this.log = options.log ?? silentLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? HTTP.TIMEOUT_MS;
    this.attempts = Math.max(1, options.attempts ?? HTTP.ATTEMPTS);
    this.backoffMs = options.backoffMs ?? HTTP.BACKOFF_MS;
  }

  async json<T = unknown>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(method, path, options, 'follow');
    const text = await response.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch (cause) {
      throw new ApiError(`${method} ${path} returned a response that is not JSON`, { status: response.status, path, cause });
    }
  }

  // The artefact endpoint answers with a redirect to a signed link; the link is returned, never followed with our credentials.
  async redirectLocation(path: string, query: Query): Promise<string> {
    const response = await this.send('GET', path, { query }, 'manual');
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      throw new ApiError(`GET ${path} did not redirect to a file (status ${response.status})`, { status: response.status, path });
    }
    assertArtefactHost(location);
    return location;
  }

  async downloadSignedUrl(url: string, maxBytes: number = HTTP.MAX_ARTEFACT_BYTES): Promise<Buffer> {
    assertArtefactHost(url);
    const where = describeUrl(url);
    const response = await this.withTimeout((signal) => this.fetchImpl(url, { signal }));
    if (!response.ok) throw new ApiError(`Download of ${where} failed (status ${response.status})`, { status: response.status, path: where });
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > maxBytes) throw new AppError(ErrorCode.Upstream, `${where} is ${declared} bytes, over the ${maxBytes} byte limit`);
    // The declared length can be missing or wrong, so the body is counted as it arrives and dropped at the limit.
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AppError(ErrorCode.Upstream, `${where} is over the ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  private async send(method: HttpMethod, path: string, options: RequestOptions, redirect: RedirectMode): Promise<Response> {
    const url = this.buildUrl(path, options.query, options.base64Query);
    const init: RequestInit = {
      method,
      redirect,
      headers: {
        authorization: this.authorization(),
        accept: 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    };
    // Only reads are retried; a repeated write could apply twice.
    const attempts = method === 'GET' ? this.attempts : 1;

    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      try {
        const response = await this.withTimeout((signal) => this.fetchImpl(url, { ...init, signal }));
        this.log.debug('http', { method, path, status: response.status, ms: Date.now() - started, attempt });
        if (response.ok || (redirect === 'manual' && response.status >= 300 && response.status < 400)) return response;
        const error = new ApiError(`${method} ${path} failed with status ${response.status}: ${await bodySnippet(response)}`, {
          status: response.status,
          path,
        });
        if (!error.retryable || attempt >= attempts) throw error;
      } catch (cause) {
        if (cause instanceof ApiError && (!cause.retryable || attempt >= attempts)) throw cause;
        if (!(cause instanceof ApiError) && attempt >= attempts) {
          throw new ApiError(`${method} ${path} failed: ${describeFailure(cause)}`, { path, cause });
        }
        this.log.debug('http retry', { method, path, attempt, reason: describeFailure(cause) });
      }
      await this.sleep(this.backoffMs * 2 ** (attempt - 1));
    }
  }

  private buildUrl(path: string, query: Query | undefined, base64Query: Record<string, string> | undefined): string {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const raw = Object.entries(base64Query ?? {}).map(([key, value]) => {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new AppError(ErrorCode.Internal, `${key} is not base64`);
      return `${encodeURIComponent(key)}=${value}`;
    });
    if (raw.length === 0) return url.toString();
    return `${url.toString()}${url.search ? '&' : '?'}${raw.join('&')}`;
  }

  private async withTimeout(run: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
    return run(AbortSignal.timeout(this.timeoutMs));
  }
}

export function basicAuthorization(username: string, accessKey: string): string {
  return `Basic ${Buffer.from(`${username}:${accessKey}`).toString('base64')}`;
}

function assertArtefactHost(url: string): void {
  const host = new URL(url).hostname;
  const known = ARTEFACT_S3_HOST.test(host) || ARTEFACT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (new URL(url).protocol !== 'https:' || !known) {
    throw new AppError(ErrorCode.Upstream, `Refusing to download from an unexpected host: ${host}`);
  }
}

// Signed links carry their signature in the query string, so only host and path are ever shown.
function describeUrl(url: string): string {
  const { origin, pathname } = new URL(url);
  return `${origin}${pathname}`;
}

function describeFailure(cause: unknown): string {
  if (cause instanceof Error) return cause.name === 'TimeoutError' ? 'timed out' : cause.message;
  return String(cause);
}

// SmartUI errors carry their reason in a JSON error or message field; gateway failures return HTML pages.
async function bodySnippet(response: Response): Promise<string> {
  const text = (await response.text().catch(() => '')).trim();
  if (!text) return 'empty body';
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown };
    const reason = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : null;
    if (reason) return reason.slice(0, 300);
  } catch {
    if (/^<(!doctype|html)/i.test(text)) return 'an HTML error page from the gateway';
  }
  return text.replace(/\s+/g, ' ').slice(0, 200);
}
