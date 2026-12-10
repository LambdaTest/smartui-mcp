import type { z } from 'zod/v4';
import { ApiError } from '../errors.js';

// Set write: true when parsing the response of a write (create project, save regions, an AI group action, ...).
// A response that does not match the schema still means the server answered, so the error is never auto-retried;
// for a write it is also flagged as possibly applied, so the caller reads the state instead of resending.
export function parse<T extends z.ZodType>(schema: T, raw: unknown, source: string, opts: { write?: boolean } = {}): z.infer<T> {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new ApiError(`Unexpected response from ${source}: ${issue?.path.join('.') || 'root'} ${issue?.message ?? ''}`.trim(), {
    path: source,
    answered: true,
    ...(opts.write ? { write: true } : {}),
  });
}
