import { z } from 'zod/v4';
import type { WriteMode } from '../constants/index.js';
import { AppError, ErrorCode, InvalidInputError } from '../errors.js';
import { toInputJsonSchema, type JsonSchema } from './json-schema.js';
import { errorResult, successResult, type ToolResult } from './results.js';
import type { ToolContext, ToolDefinition } from './tool.js';
import { CONFIRMATION_TTL_MS, type Confirmer, HOW_TO_CHANGE_WRITES, PendingConfirmations } from './write-gate.js';

const confirmationId = z
  .string()
  .trim()
  .max(40)
  .optional()
  .describe('Leave out. Send it only when an earlier call of this tool returned confirmation_required, with the same input, after the user agreed');

export interface ListedTool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export class ToolRegistry {
  private readonly tools: Map<string, ToolDefinition>;
  private readonly listing: ListedTool[];

  private readonly pending: PendingConfirmations;

  constructor(
    tools: readonly ToolDefinition[],
    private readonly context: ToolContext,
    private readonly writes: WriteMode,
    now?: () => number,
  ) {
    if (new Set(tools.map((tool) => tool.name)).size !== tools.length) throw new Error('Duplicate tool names in the registry');
    this.writeNames = new Set(tools.filter((tool) => tool.write && !tool.write.local).map((tool) => tool.name));
    // A tool that asks first also takes confirmation_id, for clients that cannot show the user a question.
    const offered = tools
      .filter((tool) => !tool.write || tool.write.local || writes !== 'off')
      .map((tool) => (this.asksFirst(tool) ? { ...tool, input: tool.input.extend({ confirmation_id: confirmationId }) } : tool));
    this.tools = new Map(offered.map((tool) => [tool.name, tool]));
    this.listing = offered.map(toListedTool);
    this.pending = new PendingConfirmations(now);
  }

  private readonly writeNames: Set<string>;

  // Account changes ask in confirm mode. A local tool that would destroy something asks in confirm mode too, and
  // in off mode, where the person has said nothing is to change without them.
  private asksFirst(tool: ToolDefinition): boolean {
    if (!tool.write) return false;
    return this.writes === 'confirm' || (tool.write.local === true && this.writes === 'off');
  }

  private async holdForConfirmation(tool: ToolDefinition, input: Record<string, unknown>, confirmation: string | undefined, confirm: Confirmer | undefined) {
    const action = await tool.write!.describe(input as never, this.context);
    return action === null ? null : hold(this.pending, tool, action, input, confirmation, confirm);
  }

  list(): ListedTool[] {
    return this.listing;
  }

  async call(name: string, args: unknown, options: { inlineImages?: boolean; confirm?: Confirmer | undefined } = {}): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool && this.writeNames.has(name)) {
      return errorResult(new AppError(ErrorCode.WritesOff, 'This server is read-only, so nothing was changed.', { hint: HOW_TO_CHANGE_WRITES }));
    }
    if (!tool) return errorResult(new InvalidInputError(`Unknown tool: ${name}`));
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      const allowed = Object.keys(tool.input.shape);
      return errorResult(new InvalidInputError(describeIssues(parsed.error.issues, allowed), 'Fix the fields listed and call the tool again.'));
    }
    this.context.files.tidy();
    try {
      const { confirmation_id: confirmation, ...input } = parsed.data as Record<string, unknown> & { confirmation_id?: string };
      if (this.asksFirst(tool)) {
        const held = await this.holdForConfirmation(tool, input, confirmation, options.confirm);
        if (held) return held;
      }
      return successResult(await tool.run(input, this.context), options.inlineImages ?? true, tool.pageContent === true);
    } catch (error) {
      if (!(error instanceof AppError) || error.code === ErrorCode.Internal) {
        this.context.log.error('tool failed', { tool: name, error: error instanceof Error ? error.message : String(error) });
      }
      return errorResult(error);
    }
  }
}

// Returns what to answer instead of running the tool, or null once the user has confirmed.
async function hold(
  pending: PendingConfirmations,
  tool: ToolDefinition,
  action: string,
  input: Record<string, unknown>,
  confirmation: string | undefined,
  confirm: Confirmer | undefined,
): Promise<ToolResult | null> {
  if (confirm) {
    if ((await confirm(action)) === 'accepted') return null;
    return errorResult(
      new AppError(ErrorCode.NotConfirmed, `Not confirmed by the user, so nothing was changed. The action was: ${action}`, {
        hint: `Do not call it again unless the user asks. In a run with nobody to answer, the question is declined. ${HOW_TO_CHANGE_WRITES}`,
      }),
    );
  }
  if (confirmation !== undefined) {
    if (pending.redeem(confirmation, tool.name, input)) return null;
    return errorResult(
      new AppError(ErrorCode.NotConfirmed, 'That confirmation_id is not valid for this exact input, was already used, or has expired. Nothing was changed.', {
        hint: 'Call the tool without confirmation_id to get a new one.',
      }),
    );
  }
  return successResult({
    summary: `Nothing was changed yet: this needs the user's confirmation. ${action}`,
    data: {
      status: 'confirmation_required',
      action,
      confirmation_id: pending.issue(tool.name, input),
      expires_in_seconds: CONFIRMATION_TTL_MS / 1000,
      next: 'Show the user the action in your own message and wait for their answer. If they agree, call this tool again with the same input plus confirmation_id. If they do not, stop.',
    },
  });
}

function toListedTool(tool: ToolDefinition): ListedTool {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: toInputJsonSchema(tool.input),
    annotations: {
      title: tool.title,
      readOnlyHint: tool.hints.readOnly,
      destructiveHint: tool.hints.destructive,
      idempotentHint: tool.hints.idempotent,
      openWorldHint: tool.hints.openWorld,
    },
  };
}

const MAX_ISSUES = 5;

interface Issue {
  code: string;
  path: PropertyKey[];
  message: string;
  input?: unknown;
  keys?: string[];
}

// Models fix all their mistakes in one retry when every problem is named, not only the first.
export function describeIssues(issues: readonly Issue[], allowed: readonly string[]): string {
  const lines = issues.slice(0, MAX_ISSUES).map((issue) => {
    const field = issue.path.map(String).join('.') || 'input';
    if (issue.code === 'unrecognized_keys') return `unknown field(s) ${(issue.keys ?? []).join(', ')}; the fields are ${allowed.join(', ')}`;
    if (issue.code === 'invalid_type' && issue.input === undefined) return `${field} is required`;
    return `${field}: ${issue.message}`;
  });
  const more = issues.length > MAX_ISSUES ? ` (and ${issues.length - MAX_ISSUES} more)` : '';
  return `Invalid input: ${lines.join('; ')}${more}.`;
}
