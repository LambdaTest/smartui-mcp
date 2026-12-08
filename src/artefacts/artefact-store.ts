import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CACHE } from '../constants/index.js';
import { silentLogger, type Logger } from '../logging/logger.js';
import { cancelledIfAborted, detached, raceCancel } from '../mcp/cancellation.js';

export interface ArtefactStore {
  get(key: string): Promise<Buffer | null>;
  // Drop any cached copy of this key so the next get fetches it again. Most artefacts are immutable, but the server
  // recomputes a screenshot's diff boxes after a region is saved, so that one key must be invalidated. Optional so a
  // plain { get } store still satisfies the interface.
  invalidate?(key: string): Promise<void>;
}

export interface ArtefactSource {
  getArtefact(key: string): Promise<Buffer | null>;
}

export interface CacheOptions {
  dir: string;
  maxBytes?: number;
  maxAgeMs?: number;
  log?: Logger;
  now?: () => number;
}

// Most artefacts are immutable once a build is written, so a cached copy never goes stale; limits only bound disk
// use. Diff boxes are the exception (the server recomputes them after a region change): callers invalidate() those.
export class CachedArtefactStore implements ArtefactStore {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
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
    this.log = options.log ?? silentLogger;
    this.now = options.now ?? Date.now;
  }

  get(key: string): Promise<Buffer | null> {
    const aborted = cancelledIfAborted<Buffer | null>();
    if (aborted) return aborted;
    const pending = this.inFlight.get(key);
    if (pending) return raceCancel(pending);
    // One download is shared between concurrent callers, so detach it from any one call's signal and race each caller against its own.
    const request = detached(() => this.load(key)).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return raceCancel(request);
  }

  async invalidate(key: string): Promise<void> {
    this.inFlight.delete(key);
    await fs.rm(this.fileFor(key), { force: true }).catch(() => {});
  }

  private async load(key: string): Promise<Buffer | null> {
    const file = this.fileFor(key);
    const cached = await fs.readFile(file).catch(() => null);
    if (cached) return cached;
    const bytes = await this.source.getArtefact(key);
    if (bytes) await this.write(file, bytes);
    return bytes;
  }

  private async write(file: string, bytes: Buffer): Promise<void> {
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, bytes, { mode: 0o600 });
      await fs.rename(temp, file);
      this.writtenSincePrune += bytes.length;
      if (this.writtenSincePrune >= CACHE.PRUNE_EVERY_BYTES) {
        this.writtenSincePrune = 0;
        await this.prune();
      }
    } catch (error) {
      this.log.warn('could not write the artefact cache', { error: error instanceof Error ? error.message : String(error) });
    }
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
