import type { z } from 'zod/v4';
import type { DashboardLinks } from '../domain/dashboard.js';
import type { Logger } from '../logging/logger.js';
import type { ActionsService } from '../services/actions-service.js';
import type { EvidenceService } from '../services/evidence-service.js';
import type { HistoryService } from '../services/history-service.js';
import type { LocalFilesService } from '../services/local-files.js';
import type { ReviewService } from '../services/review-service.js';
import type { SmartUIApi } from '../smartui/smartui-api.js';

export interface ToolHints {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  openWorld: boolean;
}

// How this server was started, as the setup check reports it. Never the access key.
export interface SetupInfo {
  environment: string;
  apiBaseUrl: string;
  username: string | null;
  credentialSource: 'environment' | 'stored_login' | null;
  storedLoginUsable: boolean;
  writes: string;
  version: string;
}

export interface ToolContext {
  setup: SetupInfo;
  api: SmartUIApi;
  evidence: EvidenceService;
  review: ReviewService;
  actions: ActionsService;
  history: HistoryService;
  files: LocalFilesService;
  links: DashboardLinks;
  log: Logger;
}

export interface ToolImage {
  label: string;
  png: Buffer;
}

export interface ToolOutput {
  summary: string;
  data: Record<string, unknown>;
  images?: ToolImage[];
}

export interface ToolDefinition<Input extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: Input;
  hints: ToolHints;
  // Set on tools that change something a person may want to keep. describe says, in words a person can agree to,
  // what this call would do, or null when this call destroys nothing. local marks a tool that only touches files
  // on this machine: it is offered in every write mode, and asks whenever the account-changing tools would or could not.
  write?: { local?: boolean; describe(input: z.infer<Input>, context: ToolContext): Promise<string | Described | null> };
  // True when the result is built only from the caller's own input and this package's words, so it needs no notice
  // that its text is data. Everything read from the account or a page gets the notice.
  ownText?: boolean;
  // plan is what describe returned for the confirmation the user gave, so the change is made to exactly that.
  run(input: z.infer<Input>, context: ToolContext, plan?: unknown): Promise<ToolOutput>;
}

export interface Described {
  action: string;
  // What was looked up to word the question, such as the screenshot ids, handed to run unchanged.
  plan?: unknown;
  // True for a change to everything matching, not to things the caller named one by one.
  bulk?: boolean;
}

export const READ_ONLY: ToolHints = { readOnly: true, destructive: false, idempotent: true, openWorld: false };

// Keeps each tool's input type tied to its own schema while the registry stores them in one list.
export function defineTool<Input extends z.ZodObject>(tool: ToolDefinition<Input>): ToolDefinition {
  return tool as unknown as ToolDefinition;
}
