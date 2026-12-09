import { ARTEFACT_HOST_SUFFIXES, ARTEFACT_S3_HOST, HTTP } from '../constants/index.js';
import { callSignal, stopIfCancelled } from '../mcp/cancellation.js';
import { ApiError, AppError, ErrorCode } from '../errors.js';
import { silentLogger, type Logger } from '../logging/logger.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';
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
  // A number from 0 to 1 for spreading retries; fixed in tests.
  random?: () => number;
}

export interface RequestOptions {
  query?: Query;
  // Base64 values sent without percent-encoding, for endpoints that decode the raw query string.
  base64Query?: Record<string, string>;
  body?: unknown;
  // True when the call changes something, so a timeout or server error cannot be taken to mean it did not happen.
  write?: boolean;
  // For the few calls SmartUI itself holds open longer than the usual limit before it answers.
  timeoutMs?: number;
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
  private readonly random: () => number;

  constructor(options: HttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.authorization = options.authorization;
    this.log = options.log ?? silentLogger;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? HTTP.TIMEOUT_MS;
    this.attempts = Math.max(1, options.attempts ?? HTTP.ATTEMPTS);
    this.backoffMs = options.backoffMs ?? HTTP.BACKOFF_MS;
    this.random = options.random ?? Math.random;
  }

  async json<T = unknown>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(method, path, options, 'follow');
    // The body is read after send(), so map a timeout or dropped connection here too; with no status it counts as unanswered, so a write keeps its may-have-applied hint.
    let text: string;
    try {
      text = await response.text();
    } catch (cause) {
      throw new ApiError(`${method} ${path} failed while reading the response body: ${describeFailure(cause)}`, { path, write: options.write === true, cause });
    }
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
    return (await this.downloadIfChanged(url, null, maxBytes))?.bytes ?? Buffer.alloc(0);
  }

  // The file with its version tag, or null when it still has the version the caller holds, in which case nothing is sent.
  async downloadIfChanged(url: string, knownVersion: string | null, maxBytes: number = HTTP.MAX_ARTEFACT_BYTES): Promise<{ bytes: Buffer; version: string | null } | null> {
    assertArtefactHost(url);
    const where = describeUrl(url);
    const response = await this.withTimeout((signal) => this.fetchImpl(url, knownVersion ? { signal, headers: { 'if-none-match': knownVersion } } : { signal }));
    if (knownVersion && response.status === 304) return null;
    if (!response.ok) throw new ApiError(`Download of ${where} failed (status ${response.status})`, { status: response.status, path: where });
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > maxBytes) throw new AppError(ErrorCode.Upstream, `${where} is ${declared} bytes, over the ${maxBytes} byte limit`);
    // The declared length can be missing or wrong, so the body is counted as it arrives and dropped at the limit.
    const version = response.headers.get('etag');
    const reader = response.body?.getReader();
    if (!reader) return { bytes: Buffer.alloc(0), version };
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
    return { bytes: Buffer.concat(chunks), version };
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
    const attempts = method === 'GET' && options.write !== true ? this.attempts : 1;

    for (let attempt = 1; ; attempt++) {
      stopIfCancelled();
      const started = Date.now();
      let wait = this.backoffMs * 2 ** (attempt - 1);
      try {
        const response = await this.withTimeout((signal) => this.fetchImpl(url, { ...init, signal }), options.timeoutMs);
        this.log.debug('http', { method, path, status: response.status, ms: Date.now() - started, attempt });
        if (response.ok || (redirect === 'manual' && response.status >= 300 && response.status < 400)) return response;
        const error = new ApiError(`${method} ${path} failed with status ${response.status}: ${await bodySnippet(response)}`, {
          status: response.status,
          path,
          write: options.write === true,
        });
        // The server says when to come back. A wait longer than a caller would sit through is not slept through:
        // the error goes back instead.
        const asked = retryAfterMs(response.headers.get('retry-after'));
        if (!error.retryable || attempt >= attempts || (asked !== null && asked > HTTP.MAX_RETRY_WAIT_MS)) throw error;
        if (asked !== null) wait = Math.max(wait, asked);
      } catch (cause) {
        if (cause instanceof AppError && !(cause instanceof ApiError)) throw cause;
        if (cause instanceof ApiError) throw cause;
        // A request that ran into our own time limit is probably still running on the server; asking again would
        // only add a second one on top of it.
        if (isTimeout(cause) || attempt >= attempts) {
          throw new ApiError(`${method} ${path} failed: ${describeFailure(cause)}`, { path, cause, write: options.write === true });
        }
        this.log.debug('http retry', { method, path, attempt, reason: describeFailure(cause) });
      }
      // Spread out, so many agents that failed together do not all come back together.
      await this.sleep(Math.round(wait * (0.5 + this.random())));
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

  // The request ends at the time limit or when the client cancels the tool call, whichever comes first.
  private async withTimeout(run: (signal: AbortSignal) => Promise<Response>, timeoutMs = this.timeoutMs): Promise<Response> {
    const limit = AbortSignal.timeout(timeoutMs);
    const cancel = callSignal();
    try {
      return await run(cancel ? AbortSignal.any([limit, cancel]) : limit);
    } catch (cause) {
      stopIfCancelled();
      throw cause;
    }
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
    let body = JSON.parse(text) as { error?: unknown; message?: unknown; body?: unknown };
    // Some SmartUI errors arrive wrapped: { statusCode, headers, body: "<the real error as JSON text>" }.
    if (typeof body.body === 'string') body = JSON.parse(body.body) as typeof body;
    const reason = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : null;
    if (reason) return reason.slice(0, 300);
  } catch {
    if (/^<(!doctype|html)/i.test(text)) return 'an HTML error page from the gateway';
  }
  return text.replace(/\s+/g, ' ').slice(0, 200);
}

function isTimeout(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
}

// Retry-After is a number of seconds or a date.
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}
