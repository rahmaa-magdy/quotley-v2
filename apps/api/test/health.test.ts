import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { validEnv } from './env.js';

describe('GET /health', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ config: loadConfig(validEnv()), logger: false, queue: false });
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers 200 with the service name', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', service: 'quotely-api' });
  });

  it('returns a request id in the body and in the header', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    const body = response.json() as { request_id: string };

    expect(body.request_id).toBeTruthy();
    expect(response.headers['x-request-id']).toBe(body.request_id);
  });

  it('keeps a caller-supplied request id so logs can be joined', async () => {
    const requestId = 'client-request-0001';
    const response = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': requestId },
    });

    expect(response.headers['x-request-id']).toBe(requestId);
    expect((response.json() as { request_id: string }).request_id).toBe(requestId);
  });

  it('replaces a malformed request id instead of trusting it', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'not a valid id' },
    });

    expect(response.headers['x-request-id']).not.toBe('not a valid id');
  });
});
