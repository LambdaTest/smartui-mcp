import type { z } from 'zod/v4';
import { ApiError } from '../errors.js';

export function parse<T extends z.ZodType>(schema: T, raw: unknown, source: string): z.infer<T> {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new ApiError(`Unexpected response from ${source}: ${issue?.path.join('.') || 'root'} ${issue?.message ?? ''}`.trim(), {
    path: source,
  });
}
