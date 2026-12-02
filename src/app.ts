import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { requireCredentials, type Config } from './config/config.js';
import { API_BASE_URL } from './constants/index.js';
import { basicAuthorization, HttpClient } from './http/http-client.js';
import { createLogger, type Logger } from './logging/logger.js';
import { ToolRegistry } from './mcp/registry.js';
import { createMcpServer } from './mcp/server.js';
import type { ToolDefinition } from './mcp/tool.js';
import { DesSmartUIApi, type SmartUIApi } from './smartui/smartui-api.js';
import { allTools } from './tools/index.js';

export interface App {
  server: Server;
  registry: ToolRegistry;
  log: Logger;
}

export interface AppOverrides {
  api?: SmartUIApi;
  tools?: readonly ToolDefinition[];
  log?: Logger;
  fetchImpl?: typeof fetch;
}

// Composition root: the only place that knows which implementation backs each interface.
export function createApp(config: Config, version: string, overrides: AppOverrides = {}): App {
  const secrets = config.credentials ? [config.credentials.accessKey] : [];
  const log = overrides.log ?? createLogger({ level: config.logLevel, secrets });
  const http = new HttpClient({
    baseUrl: API_BASE_URL[config.environment],
    authorization: () => {
      const { username, accessKey } = requireCredentials(config);
      return basicAuthorization(username, accessKey);
    },
    log,
    ...(overrides.fetchImpl ? { fetchImpl: overrides.fetchImpl } : {}),
  });
  const api = overrides.api ?? new DesSmartUIApi(http);
  const registry = new ToolRegistry(overrides.tools ?? allTools, { api, log });
  return { server: createMcpServer(registry, version), registry, log };
}
