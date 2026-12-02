import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SERVER_NAME } from '../constants/index.js';
import type { ToolRegistry } from './registry.js';

const INSTRUCTIONS =
  'SmartUI visual testing. Find a project with smartui_list_projects, then its latest build with smartui_get_build ' +
  '(build_id left out). smartui_list_screenshots lists screenshots with their ss_id; smartui_get_diff_areas shows where ' +
  'one screenshot changed. Use ids returned by these tools; do not guess them.';

export function createMcpServer(registry: ToolRegistry, version: string): Server {
  const server = new Server({ name: SERVER_NAME, version }, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: registry.list() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => registry.call(request.params.name, request.params.arguments));
  return server;
}
