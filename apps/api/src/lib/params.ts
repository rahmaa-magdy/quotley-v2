import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** make sure the ids has a correct UUID */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function uuidParam(request: FastifyRequest, name = 'id'): string {
  const value = (request.params as Record<string, unknown> | undefined)?.[name];
  if (!isUuid(value)) {
    throw AppError.badRequest('validation_error', `${name}: must be a uuid`);
  }
  return value;
}
