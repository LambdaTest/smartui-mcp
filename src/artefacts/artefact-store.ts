import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CACHE, REUSE } from '../constants/index.js';
import { silentLogger, type Logger } from '../logging/logger.js';
import { cancelledIfAborted, detached, raceCancel } from '../mcp/cancellation.js';

export interface ArtefactStore {
  // revision is the screenshot's (Screenshot.revision): a copy kept under another revision is checked again before it is served.
  get(key: string, revision: string): Promise<Buffer | null>;
  // Drop any cached copy of this key so the next get fetches it again. Used after this package itself changes what
  // SmartUI stores (a saved region), without waiting for the next screenshot list to show it. Optional so a plain
  // { get } store still satisfies the interface.
  invalidate?(key: string): Promise<void>;
}

export type ArtefactRead = { status: 'fresh'; bytes: Buffer; version: string | null } | { status: 'unchanged' } | { status: 'missing' };

export interface ArtefactSource {
  // knownVersion is the version of the copy the caller holds; "unchanged" means that copy is still current.
  readArtefact(key: string, knownVersion: string | null): Promise<ArtefactRead>;
}

export interface CacheOptions {
  dir: string;
  maxBytes?: number;
  maxAgeMs?: number;
  recheckMs?: number;
  log?: Logger;
  now?: () => number;
}

// What is known of a kept copy: the version SmartUI's storage gave it, the screenshot revisions it was confirmed
// under, and when it was last confirmed.
interface Kept {
  version: string | null;
  revisions: string[];
  checkedAt: number;
}

// A file can be rewritten under the same key: a screenshot uploaded again under the same build name, an image moved
// to the baseline, diff boxes recomputed after a region change. Each of those changes the row of a screenshot that
// uses the file, so a kept copy is served without a request to a caller whose screenshot revision it was already
// confirmed under. One file serves several rows (a baseline image, a PDF, a build that is another's baseline), so
// every revision it was confirmed under is remembered. For a revision not seen before, SmartUI is asked whether the
// file changed, and it is downloaded only if it did. The size and age limits only bound disk use.
export class CachedArtefactStore implements ArtefactStore {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly recheckMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<Buffer | null>>();
  // When each key was last confirmed by this process, so a burst of readers with different revisions asks once.
  private readonly confirmedAt = new Map<string, number>();
  private writtenSincePrune = Number.POSITIVE_INFINITY;

  constructor(
    private readonly source: ArtefactSource,
    options: CacheOptions,
  ) {
    this.dir = options.dir;
    this.maxBytes = options.maxBytes ?? CACHE.MAX_BYTES;
    this.maxAgeMs = options.maxAgeMs ?? CACHE.MAX_AGE_MS;
    this.recheckMs = options.recheckMs ?? CACHE.RECHECK_MS;
    this.log = options.log ?? silentLogger;
    this.now = options.now ?? Date.now;
  }

  get(key: string, revision: string): Promise<Buffer | null> {
    const aborted = cancelledIfAborted<Buffer | null>();
    if (aborted) return aborted;
    const pending = this.inFlight.get(key);
    if (pending) return raceCancel(pending);
    // One read is shared between concurrent callers, whatever their revisions, so it is detached from any one call's
    // signal and each caller is raced against its own. A caller that joined under another revision asks again later.
    const request = detached(() => this.load(key, revision)).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return raceCancel(request);
  }

  async invalidate(key: string): Promise<void> {
    this.inFlight.delete(key);
    this.confirmedAt.delete(key);
    await this.remove(this.fileFor(key));
  }

  private async load(key: string, revision: string): Promise<Buffer | null> {
    const file = this.fileFor(key);
    const cached = await fs.readFile(file).catch(() => null);
    // A copy with nothing recorded beside it (one kept by an earlier release) cannot be checked, so it is downloaded again.
    const kept = cached ? await this.readKept(file) : null;
    const due = kept ? this.now() - kept.checkedAt >= this.recheckMs : true;
    if (cached && kept && !due) {
      if (kept.revisions.includes(revision)) return cached;
      // The row that gave this revision was read no longer ago than this, so a copy confirmed within it is as current as the revision is.
      if (this.now() - (this.confirmedAt.get(key) ?? Number.NEGATIVE_INFINITY) < REUSE.SCREENSHOT_LIST_MS) return cached;
    }
    let read: ArtefactRead;
    try {
      read = await this.source.readArtefact(key, kept?.version ?? null);
    } catch (error) {
      // The routine check of a copy whose row has not changed must not fail a call that has the file on disk.
      if (cached && kept?.revisions.includes(revision)) return cached;
      throw error;
    }
    if (read.status === 'missing') {
      this.confirmedAt.delete(key);
      await this.remove(file);
      return null;
    }
    this.confirmedAt.set(key, this.now());
    if (read.status === 'unchanged') {
      const revisions = [revision, ...(kept?.revisions ?? []).filter((r) => r !== revision)].slice(0, CACHE.MAX_REVISIONS);
      await this.writeKept(file, { version: kept?.version ?? null, revisions, checkedAt: this.now() });
      return cached;
    }
    await this.write(file, read.bytes, { version: read.version, revisions: [revision], checkedAt: this.now() });
    return read.bytes;
  }

  private async readKept(file: string): Promise<Kept | null> {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(keptFile(file), 'utf8'));
      if (typeof raw !== 'object' || raw === null) return null;
      const { version, revisions, checkedAt } = raw as Record<string, unknown>;
      if (!Array.isArray(revisions) || typeof checkedAt !== 'number') return null;
      return { version: typeof version === 'string' ? version : null, revisions: revisions.filter((r): r is string => typeof r === 'string'), checkedAt };
    } catch {
      return null;
    }
  }

  private async writeKept(file: string, kept: Kept): Promise<void> {
    await this.replace(keptFile(file), JSON.stringify(kept)).catch((error: unknown) => this.warn(error));
  }

  private async remove(file: string): Promise<void> {
    await Promise.all([fs.rm(file, { force: true }), fs.rm(keptFile(file), { force: true })]).catch(() => {});
  }

  private async write(file: string, bytes: Buffer, kept: Kept): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      // The old record goes first: a crash between the two writes must not leave new bytes under the old version, or old bytes under the new one.
      await fs.rm(keptFile(file), { force: true });
      await this.replace(file, bytes);
      await this.replace(keptFile(file), JSON.stringify(kept));
      this.writtenSincePrune += bytes.length;
      if (this.writtenSincePrune >= CACHE.PRUNE_EVERY_BYTES) {
        this.writtenSincePrune = 0;
        await this.prune();
      }
    } catch (error) {
      this.warn(error);
    }
  }

  private warn(error: unknown): void {
    this.log.warn('could not write the artefact cache', { error: error instanceof Error ? error.message : String(error) });
  }

  private async replace(file: string, content: Buffer | string): Promise<void> {
    const temp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temp, content, { mode: 0o600 });
    await fs.rename(temp, file);
  }

  async prune(): Promise<void> {
    for (const [key, at] of this.confirmedAt) if (this.now() - at >= REUSE.SCREENSHOT_LIST_MS) this.confirmedAt.delete(key);
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const entries = await Promise.all(
      names.map(async (name) => {
        const file = path.join(this.dir, name);
        const stat = await fs.stat(file).catch(() => null);
        return stat ? { file, size: stat.size, mtime: stat.mtimeMs } : null;
      }),
    );
    const files = entries.filter((e): e is NonNullable<typeof e> => e !== null).sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    for (const entry of files) {
      total += entry.size;
      if (total > this.maxBytes || this.now() - entry.mtime > this.maxAgeMs) await fs.rm(entry.file, { force: true });
    }
  }

  private fileFor(key: string): string {
    return path.join(this.dir, `${createHash('sha256').update(key).digest('hex')}${path.extname(key)}`);
  }
}

export const KEPT_SUFFIX = '.kept.json';

// What is known of a cached file is kept beside it.
function keptFile(file: string): string {
  return `${file}${KEPT_SUFFIX}`;
}
