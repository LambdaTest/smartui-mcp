import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SERVER_NAME, type InlineImageMode } from '../constants/index.js';
import { shouldInlineImages } from './image-policy.js';
import type { Logger } from '../logging/logger.js';
import type { ToolRegistry } from './registry.js';

const INSTRUCTIONS =
  'SmartUI visual testing. Find a project with smartui_list_projects, then its latest build with smartui_get_build ' +
  '(build_id left out). smartui_list_screenshots lists screenshots with their ss_id; smartui_get_diff_areas shows where ' +
  'one screenshot changed. To judge a change, read smartui_get_change_evidence: page changes first, image crops only ' +
  'where the page changes do not explain the area. Use ids returned by these tools; do not guess them. To stop a ' +
  'change from being flagged again, call smartui_propose_regions and show the user its proposals; apply only the ones ' +
  'they approve, with smartui_add_region or, for method code_change, by adding the given snapshot options to their test ' +
  'code. Approve, reject, move and region changes are made only after the user agrees.';

export function createMcpServer(registry: ToolRegistry, version: string, inlineImages: InlineImageMode = 'auto', log?: Logger): Server {
  const server = new Server({ name: SERVER_NAME, version }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.oninitialized = () => {
    const client = server.getClientVersion();
    log?.info('client connected', { client: client?.name, version: client?.version, inlineImages: shouldInlineImages(inlineImages, client?.name) });
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: registry.list() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    registry.call(request.params.name, request.params.arguments, {
      inlineImages: shouldInlineImages(inlineImages, server.getClientVersion()?.name),
    }),
  );
  return server;
}
