import type { z } from 'zod';
import { AppError } from './errors.js';

/** Validation for the data that come from frontend, and explain the errors without stopping the program */
export function parseBody<Schema extends z.ZodTypeAny>(
  schema: Schema,
  body: unknown,
): z.infer<Schema> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join('.') || 'body';
    throw AppError.badRequest('validation_error', `${field}: ${issue?.message ?? 'is invalid'}`);
  }
  return parsed.data;
}
