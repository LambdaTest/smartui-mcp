import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CachedArtefactStore } from '../../src/artefacts/artefact-store.js';
import { dashboardLinks } from '../../src/domain/dashboard.js';
import type { Box } from '../../src/domain/types.js';
import type { Crop, ImageCropper } from '../../src/imaging/cropper.js';
import type { PageElement } from '../../src/domain/elements.js';
import type { PixelDiffer } from '../../src/imaging/pixel-diff.js';
import type { PdfTextReader } from '../../src/pdf/pdf-text.js';
import { silentLogger } from '../../src/logging/logger.js';
import { ToolRegistry } from '../../src/mcp/registry.js';
import type { ToolResult } from '../../src/mcp/results.js';
import type { ToolContext } from '../../src/mcp/tool.js';
import { FileReviewStore } from '../../src/review/review-store.js';
import { ActionsService } from '../../src/services/actions-service.js';
import { LocalFilesService } from '../../src/services/local-files.js';
import { EvidenceService, type EvidenceBudget } from '../../src/services/evidence-service.js';
import { ReviewService } from '../../src/services/review-service.js';
import { allTools } from '../../src/tools/index.js';
import { HistoryService } from '../../src/services/history-service.js';
import type { WriteMode } from '../../src/constants/index.js';
import { FakeSmartUIApi } from './fake-api.js';

export class FakeCropper implements ImageCropper {
  readonly regions: Box[] = [];
  imageSize: { width: number; height: number } | null = { width: 1280, height: 800 };

  async size(): Promise<{ width: number; height: number } | null> {
    return this.imageSize;
  }

  async crop(image: Buffer, region: Box): Promise<Crop | null> {
    this.regions.push(region);
    return { png: Buffer.from(`${image.toString()}@${region.x},${region.y}`), source: region, width: region.width, height: region.height };
  }
}

export class FakeDiffer implements PixelDiffer {
  boxes: Box[] = [];
  calls = 0;

  // Set to work the boxes out from the two images, as the real one does; otherwise boxes is returned.
  compare: ((baseline: Buffer, current: Buffer) => Box[]) | null = null;

  async diffBoxes(baseline: Buffer, current: Buffer): Promise<Box[]> {
    this.calls += 1;
    return this.compare ? this.compare(baseline, current) : this.boxes;
  }
}

// "PDFs" in tests are JSON: { "<page>": [elements] }.
export class FakePdfText implements PdfTextReader {
  async pageElements(pdf: Buffer, pageNumber: number): Promise<PageElement[] | null> {
    return (JSON.parse(pdf.toString()) as Record<string, PageElement[]>)[String(pageNumber)] ?? null;
  }
}

// keptFiles puts the real download cache between the tools and the fake API, as the server has it.
export function testContext(options: { budget?: Partial<EvidenceBudget>; maxGroups?: number; maxScreenshots?: number; writes?: WriteMode; now?: () => number; keptFiles?: boolean } = {}) {
  const api = new FakeSmartUIApi();
  if (options.now) api.now = options.now;
  const cropper = new FakeCropper();
  const differ = new FakeDiffer();
  const pdfText = new FakePdfText();
  const cropDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-crops-'));
  const evidence = new EvidenceService({
    api,
    artefacts: options.keptFiles ? new CachedArtefactStore(api, { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-cache-')), ...(options.now ? { now: options.now } : {}) }) : { get: (key) => api.getArtefact(key) },
    cropper,
    differ,
    pdfText,
    cropDir,
    ...(options.budget ? { budget: options.budget } : {}),
  });
  const reviewDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-reviews-'));
  const sleeps: number[] = [];
  const actions = new ActionsService({
    api,
    evidence,
    // As the app sends it: SmartUI records the signed-in account only for approver 'user'.
    approver: () => 'user',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const review = new ReviewService({
    api,
    evidence,
    store: new FileReviewStore(reviewDir),
    aiSummary: (projectId, buildId) => actions.aiSummaryView(projectId, buildId),
    files: { removeCrops: (ids) => new LocalFilesService({ cropDir, reviewDir, cacheDir: '' }).removeCrops(ids) },
    now: () => new Date('2026-12-02T10:00:00Z'),
    ...(options.maxGroups ? { maxGroups: options.maxGroups } : {}),
    ...(options.maxScreenshots ? { maxScreenshots: options.maxScreenshots } : {}),
  });
  const files = new LocalFilesService({ cropDir, reviewDir, cacheDir: fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-cache-')) });
  const history = new HistoryService({ api, evidence });
  const context: ToolContext = { setup: { environment: 'prod', apiBaseUrl: 'https://api.lambdatest.com', username: 'tester', credentialSource: 'environment', storedLoginUsable: true, writes: options.writes ?? 'auto', version: '0.0.0-test' }, api, evidence, review, actions, history, files, links: dashboardLinks({ standard: 'https://smartui.example.com', eu: 'https://eu-smartui.example.com' }), log: silentLogger };
  return { api, cropper, differ, pdfText, cropDir, reviewDir, evidence, review, actions, sleeps, context, registry: new ToolRegistry(allTools, context, options.writes ?? 'auto', options.now) };
}

export function text(result: ToolResult): string {
  const block = result.content.find((c) => c.type === 'text');
  return block && block.type === 'text' ? block.text : '';
}

export function data(result: ToolResult): Record<string, any> {
  return result.structuredContent as Record<string, any>;
}
