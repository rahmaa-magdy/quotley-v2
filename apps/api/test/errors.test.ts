import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { AppError } from '../src/lib/errors.js';
import { requireAuth } from '../src/plugins/request-context.js';
import { validEnv } from './env.js';

const LEAKY_MESSAGE = 'connection to db at 10.0.0.5 failed: password authentication';

describe('error envelope', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ config: loadConfig(validEnv()), logger: false, queue: false });

    app.get('/boom', async () => {
      throw new Error(LEAKY_MESSAGE);
    });

    app.get('/known-error', async () => {
      throw AppError.conflict('already_archived', 'This document is already archived.');
    });

    app.get('/needs-auth', async (request) => {
      requireAuth(request);
      return { ok: true };
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('turns an unexpected error into {code, message, request_id}', async () => {
    const response = await app.inject({ method: 'GET', url: '/boom' });

    expect(response.statusCode).toBe(500);
    expect(Object.keys(response.json() as object).sort()).toEqual([
      'code',
      'message',
      'request_id',
    ]);
    expect(response.json()).toMatchObject({ code: 'internal_error' });
  });

  it('never leaks the internal message or a stack trace', async () => {
    const response = await app.inject({ method: 'GET', url: '/boom' });

    expect(response.body).not.toContain(LEAKY_MESSAGE);
    expect(response.body).not.toContain('password authentication');
    expect(response.body).not.toMatch(/\n\s+at /);
  });

  it('keeps the code and message of a deliberate AppError', async () => {
    const response = await app.inject({ method: 'GET', url: '/known-error' });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      code: 'already_archived',
      message: 'This document is already archived.',
    });
  });

  it('answers an unknown route in the same shape', async () => {
    const response = await app.inject({ method: 'GET', url: '/nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'not_found' });
    expect((response.json() as { request_id: string }).request_id).toBeTruthy();
  });

  it('refuses a route that needs a member while the request is anonymous', async () => {
    const response = await app.inject({ method: 'GET', url: '/needs-auth' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'auth_required' });
  });
});
