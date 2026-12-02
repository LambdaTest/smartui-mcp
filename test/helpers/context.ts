import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Box } from '../../src/domain/types.js';
import type { Crop, ImageCropper } from '../../src/imaging/cropper.js';
import { silentLogger } from '../../src/logging/logger.js';
import { ToolRegistry } from '../../src/mcp/registry.js';
import type { ToolResult } from '../../src/mcp/results.js';
import type { ToolContext } from '../../src/mcp/tool.js';
import { EvidenceService, type EvidenceBudget } from '../../src/services/evidence-service.js';
import { allTools } from '../../src/tools/index.js';
import { FakeSmartUIApi } from './fake-api.js';

export class FakeCropper implements ImageCropper {
  readonly regions: Box[] = [];

  async crop(image: Buffer, region: Box): Promise<Crop | null> {
    this.regions.push(region);
    return { png: Buffer.from(`${image.toString()}@${region.x},${region.y}`), source: region, width: region.width, height: region.height };
  }
}

export function testContext(options: { budget?: Partial<EvidenceBudget> } = {}) {
  const api = new FakeSmartUIApi();
  const cropper = new FakeCropper();
  const cropDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-crops-'));
  const evidence = new EvidenceService({
    api,
    artefacts: { get: (key) => api.getArtefact(key) },
    cropper,
    cropDir,
    ...(options.budget ? { budget: options.budget } : {}),
  });
  const context: ToolContext = { api, evidence, log: silentLogger };
  return { api, cropper, cropDir, evidence, context, registry: new ToolRegistry(allTools, context) };
}

export function text(result: ToolResult): string {
  const block = result.content.find((c) => c.type === 'text');
  return block && block.type === 'text' ? block.text : '';
}

export function data(result: ToolResult): Record<string, any> {
  return result.structuredContent as Record<string, any>;
}
