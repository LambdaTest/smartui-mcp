import { AppError, ErrorCode, InvalidInputError } from '../errors.js';
import { toInputJsonSchema, type JsonSchema } from './json-schema.js';
import { errorResult, successResult, type ToolResult } from './results.js';
import type { ToolContext, ToolDefinition } from './tool.js';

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

  constructor(
    tools: readonly ToolDefinition[],
    private readonly context: ToolContext,
  ) {
    this.tools = new Map(tools.map((tool) => [tool.name, tool]));
    if (this.tools.size !== tools.length) throw new Error('Duplicate tool names in the registry');
    this.listing = tools.map(toListedTool);
  }

  list(): ListedTool[] {
    return this.listing;
  }

  async call(name: string, args: unknown, options: { inlineImages?: boolean } = {}): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return errorResult(new InvalidInputError(`Unknown tool: ${name}`));
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      const allowed = Object.keys(tool.input.shape);
      return errorResult(new InvalidInputError(describeIssues(parsed.error.issues, allowed), 'Fix the fields listed and call the tool again.'));
    }
    try {
      return successResult(await tool.run(parsed.data, this.context), options.inlineImages ?? true, tool.pageContent === true);
    } catch (error) {
      if (!(error instanceof AppError) || error.code === ErrorCode.Internal) {
        this.context.log.error('tool failed', { tool: name, error: error instanceof Error ? error.message : String(error) });
      }
      return errorResult(error);
    }
  }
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
