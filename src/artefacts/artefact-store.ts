import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../constants/index.js';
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

// What is known of a kept copy: the version SmartUI's storage gave it, the screenshot revision it was last confirmed under, and when.
interface Kept {
  version: string | null;
  revision: string;
  checkedAt: number;
}

// A file can be rewritten under the same key: a screenshot uploaded again under the same build name, an image moved
// to the baseline, diff boxes recomputed after a region change. Each of those changes the screenshot's row, so a kept
// copy is served without asking only while the row's revision is the one it was confirmed under. When the revision
// differs, SmartUI is asked whether the file changed, and it is downloaded only if it did. A copy not confirmed for
// recheckMs is asked about once more, in case a file is ever rewritten without its row changing. The size and age
// limits only bound disk use.
export class CachedArtefactStore implements ArtefactStore {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly recheckMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<Buffer | null>>();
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
    const flight = `${revision}\n${key}`;
    const pending = this.inFlight.get(flight);
    if (pending) return raceCancel(pending);
    // One download is shared between concurrent callers, so detach it from any one call's signal and race each caller against its own.
    const request = detached(() => this.load(key, revision)).finally(() => this.inFlight.delete(flight));
    this.inFlight.set(flight, request);
    return raceCancel(request);
  }

  async invalidate(key: string): Promise<void> {
    for (const flight of this.inFlight.keys()) if (flight.endsWith(`\n${key}`)) this.inFlight.delete(flight);
    await this.remove(this.fileFor(key));
  }

  private async load(key: string, revision: string): Promise<Buffer | null> {
    const file = this.fileFor(key);
    const cached = await fs.readFile(file).catch(() => null);
    // A copy with nothing recorded beside it (one kept by an earlier release) cannot be checked, so it is downloaded again.
    const kept = cached ? await this.readKept(file) : null;
    if (cached && kept && kept.revision === revision && this.now() - kept.checkedAt < this.recheckMs) return cached;
    const read = await this.source.readArtefact(key, kept?.version ?? null);
    if (read.status === 'missing') {
      await this.remove(file);
      return null;
    }
    if (read.status === 'unchanged') {
      await this.writeKept(file, { version: kept?.version ?? null, revision, checkedAt: this.now() });
      return cached;
    }
    await this.write(file, read.bytes, { version: read.version, revision, checkedAt: this.now() });
    return read.bytes;
  }

  private async readKept(file: string): Promise<Kept | null> {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(keptFile(file), 'utf8'));
      if (typeof raw !== 'object' || raw === null) return null;
      const { version, revision, checkedAt } = raw as Record<string, unknown>;
      if (typeof revision !== 'string' || typeof checkedAt !== 'number') return null;
      return { version: typeof version === 'string' ? version : null, revision, checkedAt };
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
