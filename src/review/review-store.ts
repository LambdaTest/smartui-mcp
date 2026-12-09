import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { safeSegment } from '../artefacts/file-names.js';
import { AppError, ErrorCode } from '../errors.js';
import { reviewFileSchema, type ReviewFile } from './model.js';

// What a review covers: the whole build (both null), one screenshot name, or some of its variants.
export type ReviewScopeKey = ReviewFile['scope'];

export const WHOLE_BUILD: ReviewScopeKey = { screenshotName: null, variant: null };

// A build has one review of the whole build and, beside it, one for each page or variant reviewed on its own, so
// looking at one page never costs the review of the build.
export interface ReviewStore {
  load(projectId: string, buildId: string, scope?: ReviewScopeKey): Promise<ReviewFile | null>;
  // Saved under the file's own scope.
  save(file: ReviewFile): Promise<void>;
  remove(projectId: string, buildId: string, scope?: ReviewScopeKey): Promise<boolean>;
  // Every review of the build that can be read.
  all(projectId: string, buildId: string): Promise<ReviewFile[]>;
  // Runs one read-modify-write at a time per review, so two clients cannot overwrite each other's findings.
  withLock<T>(projectId: string, buildId: string, work: () => Promise<T>, scope?: ReviewScopeKey): Promise<T>;
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const LOCK_BEAT_MS = 5_000;

export interface LockTiming {
  staleMs: number;
  waitMs: number;
  beatMs: number;
}

export class FileReviewStore implements ReviewStore {
  private readonly timing: LockTiming;

  constructor(
    private readonly dir: string,
    timing: Partial<LockTiming> = {},
  ) {
    this.timing = { staleMs: LOCK_STALE_MS, waitMs: LOCK_WAIT_MS, beatMs: LOCK_BEAT_MS, ...timing };
  }

  async load(projectId: string, buildId: string, scope: ReviewScopeKey = WHOLE_BUILD): Promise<ReviewFile | null> {
    const text = await fs.readFile(this.fileFor(projectId, buildId, scope), 'utf8').catch(() => null);
    if (text === null) return null;
    const file = parseReview(text);
    if (!file) {
      throw new AppError(ErrorCode.Internal, `The saved review of build ${buildId} is unreadable.`, {
        hint: 'Start it again with restart set to true.',
      });
    }
    return file;
  }

  async all(projectId: string, buildId: string): Promise<ReviewFile[]> {
    const folder = path.join(this.dir, safe(projectId));
    const names = await fs.readdir(folder).catch(() => [] as string[]);
    const own = new RegExp(`^${escapeRegExp(safe(buildId))}(\\.[0-9a-f]{${SCOPE_TAG_CHARS}})?\\.json$`);
    const files = await Promise.all(names.filter((name) => own.test(name)).map(async (name) => parseReview(await fs.readFile(path.join(folder, name), 'utf8').catch(() => ''))));
    return files.filter((file): file is ReviewFile => file !== null && file.buildId === buildId);
  }

  async save(file: ReviewFile): Promise<void> {
    const target = this.fileFor(file.projectId, file.buildId, file.scope);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(file, null, 1), { mode: 0o600 });
    await fs.rename(temp, target);
  }

  async remove(projectId: string, buildId: string, scope: ReviewScopeKey = WHOLE_BUILD): Promise<boolean> {
    try {
      await fs.rm(this.fileFor(projectId, buildId, scope));
      return true;
    } catch {
      return false;
    }
  }

  async withLock<T>(projectId: string, buildId: string, work: () => Promise<T>, scope: ReviewScopeKey = WHOLE_BUILD): Promise<T> {
    const lock = `${this.fileFor(projectId, buildId, scope)}.lock`;
    await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
    const owner = randomUUID();
    await acquire(lock, owner, this.timing);
    // Planning a large review outlasts the age at which a lock counts as abandoned, so the lock is touched while
    // the work goes on; only a holder that really stopped lets it grow old.
    const beat = setInterval(() => void fs.utimes(lock, new Date(), new Date()).catch(() => undefined), this.timing.beatMs);
    try {
      return await work();
    } finally {
      clearInterval(beat);
      // Removed only if it is still ours: if it was taken over, it is someone else's lock now.
      const holder = await fs.readFile(lock, 'utf8').catch(() => null);
      if (holder === owner) await fs.rm(lock, { force: true });
    }
  }

  // The review of the whole build keeps the plain name it always had; a narrower one adds a tag made from its scope.
  private fileFor(projectId: string, buildId: string, scope: ReviewScopeKey): string {
    const tag = scopeTag(scope);
    return path.join(this.dir, safe(projectId), `${safe(buildId)}${tag ? `.${tag}` : ''}.json`);
  }
}

const SCOPE_TAG_CHARS = 12;

// Names a scope in file names and in the group ids of its review; empty for the whole build.
export function scopeTag(scope: ReviewScopeKey): string {
  if (!scope.screenshotName && !scope.variant) return '';
  return createHash('sha256').update(`${(scope.screenshotName ?? '').toLowerCase()}\n${(scope.variant ?? '').toLowerCase()}`).digest('hex').slice(0, SCOPE_TAG_CHARS);
}

// Corrupt JSON and a file of another shape are the same thing to the caller: a review that cannot be read.
function parseReview(text: string): ReviewFile | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = reviewFileSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function acquire(lock: string, owner: string, timing: LockTiming): Promise<void> {
  const deadline = Date.now() + timing.waitMs;
  for (;;) {
    try {
      const handle = await fs.open(lock, 'wx', 0o600);
      await handle.writeFile(owner);
      await handle.close();
      return;
    } catch {
      const stat = await fs.stat(lock).catch(() => null);
      // A crashed client leaves its lock behind; one older than any real write is taken over.
      if (stat && Date.now() - stat.mtimeMs > timing.staleMs) await fs.rm(lock, { force: true });
      else if (Date.now() > deadline) throw new AppError(ErrorCode.Upstream, 'Another client is updating this review.', { retryable: true });
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

const safe = safeSegment;
