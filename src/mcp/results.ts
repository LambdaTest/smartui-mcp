import { AppError, ErrorCode } from '../errors.js';
import type { ToolOutput } from './tool.js';

export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

// Some clients read only the text block, so the JSON is repeated there after the summary.
export function successResult(output: ToolOutput): ToolResult {
  return {
    content: [{ type: 'text', text: `${output.summary}\n${JSON.stringify(output.data)}` }],
    structuredContent: output.data,
  };
}

export function errorResult(error: unknown): ToolResult {
  const appError = error instanceof AppError ? error : new AppError(ErrorCode.Internal, 'Unexpected error while running the tool.');
  const payload = {
    error: {
      code: appError.code,
      message: appError.message,
      retryable: appError.retryable,
      ...(appError.hint ? { hint: appError.hint } : {}),
    },
  };
  const hint = appError.hint ? `\nHint: ${appError.hint}` : '';
  return {
    content: [{ type: 'text', text: `Error [${appError.code}]: ${appError.message}${hint}` }],
    structuredContent: payload,
    isError: true,
  };
}
