import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { safeSegment } from '../artefacts/file-names.js';
import { AppError, ErrorCode } from '../errors.js';
import { reviewFileSchema, type ReviewFile } from './model.js';

export interface ReviewStore {
  load(projectId: string, buildId: string): Promise<ReviewFile | null>;
  save(file: ReviewFile): Promise<void>;
  remove(projectId: string, buildId: string): Promise<boolean>;
  // Runs one read-modify-write at a time per build, so two clients cannot overwrite each other's findings.
  withLock<T>(projectId: string, buildId: string, work: () => Promise<T>): Promise<T>;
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

  async load(projectId: string, buildId: string): Promise<ReviewFile | null> {
    const text = await fs.readFile(this.fileFor(projectId, buildId), 'utf8').catch(() => null);
    if (text === null) return null;
    // Corrupt JSON must give the same "start it again" guidance, not a raw SyntaxError that loses the restart hint.
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const parsed = reviewFileSchema.safeParse(json);
    if (!parsed.success) {
      throw new AppError(ErrorCode.Internal, `The saved review of build ${buildId} is unreadable.`, {
        hint: 'Start it again with restart set to true.',
      });
    }
    return parsed.data;
  }

  async save(file: ReviewFile): Promise<void> {
    await fs.mkdir(path.dirname(this.fileFor(file.projectId, file.buildId)), { recursive: true, mode: 0o700 });
    const target = this.fileFor(file.projectId, file.buildId);
    const temp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(temp, JSON.stringify(file, null, 1), { mode: 0o600 });
    await fs.rename(temp, target);
  }

  async remove(projectId: string, buildId: string): Promise<boolean> {
    try {
      await fs.rm(this.fileFor(projectId, buildId));
      return true;
    } catch {
      return false;
    }
  }

  async withLock<T>(projectId: string, buildId: string, work: () => Promise<T>): Promise<T> {
    const lock = `${this.fileFor(projectId, buildId)}.lock`;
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

  private fileFor(projectId: string, buildId: string): string {
    return path.join(this.dir, safe(projectId), `${safe(buildId)}.json`);
  }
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
