import type { InlineImageMode } from '../constants/index.js';

// Image blocks in tool results reach the model only in some clients; elsewhere they are dropped or sent as base64 text,
// which costs about 20k tokens an image. Claude's own clients render them; the rest get file paths, which they can open
// for the cost of a path.
const RENDERING_CLIENTS = /claude/i;

export function shouldInlineImages(mode: InlineImageMode, clientName: string | undefined): boolean {
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  return RENDERING_CLIENTS.test(clientName ?? '');
}
