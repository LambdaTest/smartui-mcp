import { AppError, ErrorCode } from '../errors.js';
import type { ToolOutput } from './tool.js';

export type ContentBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

export interface ToolResult {
  [key: string]: unknown;
  content: ContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

// Some clients read only the text block, so the JSON is repeated there after the summary.
// Each image follows a one-line text label, since image blocks carry no caption of their own.
export function successResult(output: ToolOutput, inlineImages = true): ToolResult {
  const crops = output.images ?? [];
  const images: ContentBlock[] = inlineImages
    ? crops.flatMap((image) => [
        { type: 'text' as const, text: image.label },
        { type: 'image' as const, data: image.png.toString('base64'), mimeType: 'image/png' },
      ])
    : crops.length > 0
      ? [{ type: 'text' as const, text: `${crops.length} crop image(s) were not sent because this client does not show images in tool results; open the files listed under crops to view them.` }]
      : [];
  return {
    content: [{ type: 'text', text: `${output.summary}\n${JSON.stringify(output.data)}` }, ...images],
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
