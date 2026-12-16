import path from 'node:path';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CachedArtefactStore, type ArtefactStore } from './artefacts/artefact-store.js';
import { requireCredentials, type Config } from './config/config.js';
import { API_BASE_URL, DASHBOARD_BASE_URL } from './constants/index.js';
import { dashboardLinks } from './domain/dashboard.js';
import { basicAuthorization, HttpClient } from './http/http-client.js';
import { SharpCropper, type ImageCropper } from './imaging/cropper.js';
import { SharpPixelDiffer, type PixelDiffer } from './imaging/pixel-diff.js';
import { UnpdfTextReader } from './pdf/pdf-text.js';
import { createLogger, type Logger } from './logging/logger.js';
import { ToolRegistry } from './mcp/registry.js';
import { createMcpServer } from './mcp/server.js';
import { HistoryService } from './services/history-service.js';
import type { ToolDefinition } from './mcp/tool.js';
import { FileReviewStore } from './review/review-store.js';
import { ActionsService } from './services/actions-service.js';
import { EvidenceService } from './services/evidence-service.js';
import { LocalFilesService } from './services/local-files.js';
import { ReviewService } from './services/review-service.js';
import { DesSmartUIApi, type SmartUIApi } from './smartui/smartui-api.js';
import { allTools } from './tools/index.js';

export interface App {
  server: Server;
  registry: ToolRegistry;
  log: Logger;
}

export interface AppOverrides {
  api?: SmartUIApi;
  artefacts?: ArtefactStore;
  cropper?: ImageCropper;
  differ?: PixelDiffer;
  tools?: readonly ToolDefinition[];
  log?: Logger;
  fetchImpl?: typeof fetch;
}

// Composition root: the only place that knows which implementation backs each interface.
export function createApp(config: Config, version: string, overrides: AppOverrides = {}): App {
  const secrets = config.credentials ? [config.credentials.accessKey] : [];
  const log = overrides.log ?? createLogger({ level: config.logLevel, secrets });
  const http = new HttpClient({
    baseUrl: config.apiBaseUrl,
    authorization: () => {
      const { username, accessKey } = requireCredentials(config);
      return basicAuthorization(username, accessKey);
    },
    log,
    ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
  });
  const api = overrides.api ?? new DesSmartUIApi(http);
  // Cache and crops are split by environment so files of one never mix with another's.
  const envHome = path.join(config.homeDir, config.apiBaseUrl === API_BASE_URL[config.environment] ? config.environment : new URL(config.apiBaseUrl).hostname);
  const artefacts = overrides.artefacts ?? new CachedArtefactStore(api, { dir: path.join(envHome, 'cache'), log });
  const evidence = new EvidenceService({
    api,
    artefacts,
    cropper: overrides.cropper ?? new SharpCropper(),
    differ: overrides.differ ?? new SharpPixelDiffer(),
    pdfText: new UnpdfTextReader(),
    cropDir: path.join(envHome, 'crops'),
  });
  const files = new LocalFilesService({ cropDir: path.join(envHome, 'crops'), reviewDir: path.join(envHome, 'reviews'), cacheDir: path.join(envHome, 'cache') });
  files.prune().then(
    (report) => log.debug('local files pruned', { ...report, keptReviews: report.keptReviews.length }),
    (error: unknown) => log.warn('local file prune failed', { error: String(error) }),
  );
  // DES records approved_by from the signed-in account only when approver is 'user', as the dashboard sends it;
  // the username left approved_by empty (operation/approve.go, 16 Dec 2026 audit).
  const actions = new ActionsService({ api, evidence, approver: () => 'user' });
  const review = new ReviewService({ api, evidence, files, store: new FileReviewStore(path.join(envHome, 'reviews')), aiSummary: (projectId, buildId) => actions.aiSummaryView(projectId, buildId) });
  const history = new HistoryService({ api, evidence });
  // The dashboard's address is known for the two environments (EU or not); behind an overridden API address it is not.
  const links = dashboardLinks(config.apiBaseUrl === API_BASE_URL[config.environment] ? DASHBOARD_BASE_URL[config.environment] : null);
  const registry = new ToolRegistry(
    overrides.tools ?? allTools,
    { setup: { environment: config.environment, apiBaseUrl: config.apiBaseUrl, username: config.credentials?.username ?? null, credentialSource: config.credentialSource, storedLoginUsable: config.storedLoginUsable, writes: config.writes, version }, api, evidence, review, actions, history, files, links, log },
    config.writes,
  );
  return { server: createMcpServer(registry, version, config.inlineImages, log, config.writes, { environment: config.environment, apiBaseUrl: config.apiBaseUrl }), registry, log };
}
