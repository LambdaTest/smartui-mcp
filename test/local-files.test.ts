import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ReviewFile } from '../src/review/model.js';
import { LocalFilesService } from '../src/services/local-files.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-02T12:00:00Z');

function review(buildId: string, screenshotId: string, judged: boolean): ReviewFile {
  return {
    version: 1,
    projectId: 'p',
    buildId,
    buildName: buildId,
    buildType: null,
    projectCategory: null,
    scope: { screenshotName: null, variant: null },
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    evidence: {},
    history: {},
    planned: null,
    groups: [
      {
        id: 'g1',
        kind: 'page_change',
        summary: 'x',
        labels: [],
        largestMovePx: 0, largestPushPx: 0, elements: [], causes: [], ai: null,
        members: [{ screenshotId, screenshotName: 'n', variant: 'v', areaIds: ['a1'], rects: [] }],
        finding: judged ? { verdict: 'bug', description: 'd', reason: null, region: null, submittedAt: '2026-11-01T00:00:00Z' } : null,
      },
    ],
    truncatedGroups: 0,
    truncatedScreenshotIds: [], unplannedScreenshots: 0, groupedBy: 'page_changes' as const, aiSummary: null,
  } as ReviewFile;
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-files-'));
  const dirs = { cropDir: path.join(root, 'crops'), reviewDir: path.join(root, 'reviews'), cacheDir: path.join(root, 'cache') };
  const at = (file: string, ageDays: number) => {
    const time = new Date(NOW - ageDays * DAY);
    fs.utimesSync(file, time, time);
  };
  const crop = (id: string, ageDays: number) => {
    fs.mkdirSync(path.join(dirs.cropDir, id), { recursive: true });
    fs.writeFileSync(path.join(dirs.cropDir, id, 'a1-current.png'), 'x'.repeat(100));
    at(path.join(dirs.cropDir, id), ageDays);
  };
  const saveReview = (file: ReviewFile, ageDays: number) => {
    const target = path.join(dirs.reviewDir, file.projectId, `${file.buildId}.json`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(file));
    at(target, ageDays);
  };
  fs.mkdirSync(dirs.cacheDir, { recursive: true });
  fs.writeFileSync(path.join(dirs.cacheDir, 'abc'), 'cached');
  const service = new LocalFilesService({ ...dirs, now: () => NOW });
  const exists = (...parts: string[]) => fs.existsSync(path.join(...parts));
  return { dirs, crop, saveReview, service, exists };
}

describe('LocalFilesService', () => {
  it('prunes only what has aged out, and never what an open review uses', async () => {
    const { dirs, crop, saveReview, service, exists } = setup();
    saveReview(review('open-build', 'ss-open', false), 60);
    saveReview(review('done-old', 'ss-done', true), 45);
    saveReview(review('done-new', 'ss-recent', true), 2);
    crop('ss-open', 60);
    crop('ss-old', 10);
    crop('ss-recent', 1);

    const report = await service.prune();

    expect(exists(dirs.cropDir, 'ss-open')).toBe(true);
    expect(exists(dirs.cropDir, 'ss-old')).toBe(false);
    expect(exists(dirs.cropDir, 'ss-recent')).toBe(true);
    expect(exists(dirs.reviewDir, 'p', 'done-old.json')).toBe(false);
    expect(exists(dirs.reviewDir, 'p', 'done-new.json')).toBe(true);
    expect(exists(dirs.reviewDir, 'p', 'open-build.json')).toBe(true);
    expect(exists(dirs.cacheDir, 'abc')).toBe(true);
    expect(report).toMatchObject({ cropFolders: 1, reviewFiles: 1, cacheFiles: 0, keptReviews: [{ buildId: 'open-build', reviewed: 0, total: 1 }] });
  });

  it('cleans everything an open review does not need, on request', async () => {
    const { dirs, crop, saveReview, service, exists } = setup();
    saveReview(review('open-build', 'ss-open', false), 0);
    saveReview(review('done', 'ss-done', true), 0);
    crop('ss-open', 0);
    crop('ss-done', 0);

    const report = await service.clean();

    expect(exists(dirs.cropDir, 'ss-open')).toBe(true);
    expect(exists(dirs.cropDir, 'ss-done')).toBe(false);
    expect(exists(dirs.reviewDir, 'p', 'done.json')).toBe(false);
    expect(exists(dirs.cacheDir, 'abc')).toBe(false);
    expect(report.bytesFreed).toBeGreaterThan(100);
  });
});
