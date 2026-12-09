import fs from 'node:fs/promises';
import path from 'node:path';
import { KEPT_SUFFIX } from '../artefacts/artefact-store.js';
import { safeSegment } from '../artefacts/file-names.js';
import { LOCAL_FILES } from '../constants/index.js';
import { reviewFileSchema, type ReviewFile } from '../review/model.js';

export interface LocalFilesDeps {
  cropDir: string;
  reviewDir: string;
  cacheDir: string;
  now?: () => number;
  cropMaxAgeMs?: number;
  finishedReviewMaxAgeMs?: number;
  cropsMaxBytes?: number;
  tidyEveryMs?: number;
}

export interface OpenReview {
  projectId: string;
  buildId: string;
  buildName: string;
  reviewed: number;
  total: number;
}

export interface CleanupReport {
  cropFolders: number;
  reviewFiles: number;
  cacheFiles: number;
  bytesFreed: number;
  keptReviews: OpenReview[];
}

interface ReviewEntry {
  file: string;
  review: ReviewFile;
  mtimeMs: number;
  open: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Crops and review files are kept while a review still needs them: a review is open until every group has a finding,
// and nothing it points at is removed, however old, until it is finished or reset.
export class LocalFilesService {
  private readonly now: () => number;
  private readonly cropMaxAgeMs: number;
  private readonly finishedReviewMaxAgeMs: number;

  constructor(private readonly deps: LocalFilesDeps) {
    this.now = deps.now ?? Date.now;
    this.cropMaxAgeMs = deps.cropMaxAgeMs ?? 7 * DAY_MS;
    this.finishedReviewMaxAgeMs = deps.finishedReviewMaxAgeMs ?? 30 * DAY_MS;
  }

  // Run on start: only what has aged out, and the oldest crops past the size limit.
  async prune(): Promise<CleanupReport> {
    return this.sweep({ cropAgeMs: this.cropMaxAgeMs, reviewAgeMs: this.finishedReviewMaxAgeMs, cache: false });
  }

  private lastTidy = 0;

  // Called after tool calls; does the same as prune, at most once in a while, so limits hold in a long session.
  tidy(): void {
    if (this.now() - this.lastTidy < (this.deps.tidyEveryMs ?? LOCAL_FILES.TIDY_EVERY_MS)) return;
    this.lastTidy = this.now();
    void this.prune().catch(() => undefined);
  }

  // On request: everything no open review needs, plus the download cache, which is fetched again when needed.
  async clean(): Promise<CleanupReport> {
    return this.sweep({ cropAgeMs: 0, reviewAgeMs: 0, cache: true });
  }

  async removeCrops(screenshotIds: Iterable<string>): Promise<void> {
    for (const id of screenshotIds) await fs.rm(path.join(this.deps.cropDir, safeSegment(id)), { recursive: true, force: true });
  }

  private async sweep(rules: { cropAgeMs: number; reviewAgeMs: number; cache: boolean }): Promise<CleanupReport> {
    const reviews = await this.reviews();
    const report: CleanupReport = { cropFolders: 0, reviewFiles: 0, cacheFiles: 0, bytesFreed: 0, keptReviews: [] };
    const protectedShots = new Set<string>();
    for (const entry of reviews) {
      if (entry.open) {
        for (const id of screenshotIdsOf(entry.review)) protectedShots.add(safeSegment(id));
        report.keptReviews.push(summarise(entry.review));
      } else if (this.now() - entry.mtimeMs >= rules.reviewAgeMs) {
        report.bytesFreed += await sizeOf(entry.file);
        await fs.rm(entry.file, { force: true });
        report.reviewFiles += 1;
      }
    }
    const kept: { folder: string; size: number; mtimeMs: number }[] = [];
    for (const name of await listDir(this.deps.cropDir)) {
      const folder = path.join(this.deps.cropDir, name);
      const stat = await fs.stat(folder).catch(() => null);
      if (!stat || protectedShots.has(name)) continue;
      if (this.now() - stat.mtimeMs < rules.cropAgeMs) {
        kept.push({ folder, size: await sizeOf(folder), mtimeMs: stat.mtimeMs });
        continue;
      }
      report.bytesFreed += await sizeOf(folder);
      await fs.rm(folder, { recursive: true, force: true });
      report.cropFolders += 1;
    }
    // Crops that no open review needs also have a size limit; the newest are kept.
    let total = 0;
    for (const entry of kept.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      total += entry.size;
      if (total <= (this.deps.cropsMaxBytes ?? LOCAL_FILES.CROPS_MAX_BYTES)) continue;
      report.bytesFreed += entry.size;
      await fs.rm(entry.folder, { recursive: true, force: true });
      report.cropFolders += 1;
    }
    if (rules.cache) {
      for (const name of await listDir(this.deps.cacheDir)) {
        const file = path.join(this.deps.cacheDir, name);
        report.bytesFreed += await sizeOf(file);
        await fs.rm(file, { recursive: true, force: true });
        // The record kept beside a cached file goes with it and is not a file of its own to the user.
        if (!name.endsWith(KEPT_SUFFIX)) report.cacheFiles += 1;
      }
    }
    return report;
  }

  private async reviews(): Promise<ReviewEntry[]> {
    const entries: ReviewEntry[] = [];
    for (const project of await listDir(this.deps.reviewDir)) {
      const folder = path.join(this.deps.reviewDir, project);
      for (const name of await listDir(folder)) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(folder, name);
        const [text, stat] = await Promise.all([fs.readFile(file, 'utf8').catch(() => null), fs.stat(file).catch(() => null)]);
        const parsed = text ? reviewFileSchema.safeParse(safeJson(text)) : null;
        // An unreadable review file is left alone; smartui_clean_local_files with that build is how it gets removed.
        if (!parsed?.success || !stat) continue;
        entries.push({ file, review: parsed.data, mtimeMs: stat.mtimeMs, open: parsed.data.groups.some((g) => g.finding === null) });
      }
    }
    return entries;
  }
}

export function screenshotIdsOf(review: ReviewFile): Set<string> {
  return new Set([...review.groups.flatMap((g) => g.members.map((m) => m.screenshotId)), ...Object.keys(review.evidence)]);
}

function summarise(review: ReviewFile): OpenReview {
  return {
    projectId: review.projectId,
    buildId: review.buildId,
    buildName: review.buildName,
    reviewed: review.groups.filter((g) => g.finding !== null).length,
    total: review.groups.length,
  };
}

async function listDir(dir: string): Promise<string[]> {
  return fs.readdir(dir).catch(() => [] as string[]);
}

async function sizeOf(target: string): Promise<number> {
  const stat = await fs.stat(target).catch(() => null);
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const name of await listDir(target)) total += await sizeOf(path.join(target, name));
  return total;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

