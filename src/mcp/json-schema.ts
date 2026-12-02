import { z } from 'zod/v4';

export type JsonSchema = Record<string, unknown>;

// Clients hand these schemas to many models; OpenAI strict mode and Gemini reject unions and meta keys, so they are kept flat.
export function toInputJsonSchema(schema: z.ZodObject): JsonSchema {
  const json = z.toJSONSchema(schema, { target: 'draft-7', unrepresentable: 'throw' }) as JsonSchema;
  return stripNoise(json) as JsonSchema;
}

function stripNoise(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripNoise);
  if (!node || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema') continue;
    if ((key === 'maximum' && value === Number.MAX_SAFE_INTEGER) || (key === 'minimum' && value === Number.MIN_SAFE_INTEGER)) continue;
    out[key] = stripNoise(value);
  }
  return out;
}
