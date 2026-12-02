import type { z } from 'zod/v4';
import type { SmartUIApi } from '../smartui/smartui-api.js';
import type { Logger } from '../logging/logger.js';

export interface ToolHints {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
}

export interface ToolContext {
  api: SmartUIApi;
  log: Logger;
}

export interface ToolOutput {
  summary: string;
  data: Record<string, unknown>;
}

export interface ToolDefinition<Input extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: Input;
  hints: ToolHints;
  run(input: z.infer<Input>, context: ToolContext): Promise<ToolOutput>;
}

export const READ_ONLY: ToolHints = { readOnly: true, destructive: false, idempotent: true, openWorld: false };

// Keeps each tool's input type tied to its own schema while the registry stores them in one list.
export function defineTool<Input extends z.ZodObject>(tool: ToolDefinition<Input>): ToolDefinition {
  return tool as unknown as ToolDefinition;
}
