/**
 * Phase 10: the deployment surface, proved locally.
 *
 *   TEST_DATABASE_URL=postgres://quotely:quotely@localhost:5432/quotely_test npm test
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { runDown, runUp, seed, SEED_IDS } from '@quotely/db';
import { buildApp } from '../src/app.js';
import { ConfigError, ENV_CONTRACT, ENV_KEYS, loadConfig } from '../src/config.js';
import { ALERT_THRESHOLDS } from '../src/lib/metrics.js';
import { createStubAiClient } from '../src/services/ai/index.js';
import { MemoryStorage } from './memory-storage.js';
import { MemorySearch } from './memory-search.js';
import { imageOnlyPdf } from './multipart.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const PASSWORD = 'Quotely-dev-2026!';

describeWithDatabase('Phase 10: deployment', () => {
  let app: FastifyInstance;
  let client: Client;
  let storage: MemoryStorage;
  let adminToken: string;
  const logLines: string[] = [];

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 7);
    await runUp(client);
    await seed(client);

    storage = new MemoryStorage();
    app = await buildApp({
      // info level on purpose: the test reads the lines the logger emits.
      config: loadConfig(
        validEnv({ DATABASE_URL: databaseUrl, WORKER_ENABLED: 'true', LOG_LEVEL: 'info' }),
      ),
      logger: true,
      loggerStream: { write: (chunk: string) => logLines.push(chunk) },
      queue: true,
      storage,
      search: new MemorySearch(),
      ai: createStubAiClient(),
    });
    await app.ready();

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'admin@quotely.local', password: PASSWORD },
    });
    adminToken = (login.json() as { access_token: string }).access_token;
  });

  afterAll(async () => {
    await app?.close();
    await client?.end();
  });

  function headers(): Record<string, string> {
    return { authorization: `Bearer ${adminToken}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  it('refuses to boot in production with a stub, a plain URL or the example secret', () => {
    const weak = validEnv({
      DATABASE_URL: databaseUrl as string,
      NODE_ENV: 'production',
      AI_SERVICE_URL: 'http://ai.example.test',
      SEARCH_SERVICE_URL: 'https://search.example.test',
      JWT_SECRET: 'replace-me-with-at-least-32-random-characters',
    });

    let error: unknown;
    try {
      loadConfig(weak);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as ConfigError).message;
    expect(message).toContain('AI_SERVICE_MODE');
    expect(message).toContain('SEARCH_SERVICE_MODE');
    expect(message).toContain('AI_SERVICE_URL');
    expect(message).toContain('JWT_SECRET');
    // The message names the variable, never the value.
    expect(message).not.toContain('replace-me-with-at-least-32-random-characters');

    // The same values with the modes and URLs production demands are accepted.
    const good = loadConfig(
      validEnv({
        DATABASE_URL: databaseUrl as string,
        NODE_ENV: 'production',
        AI_SERVICE_MODE: 'http',
        SEARCH_SERVICE_MODE: 'http',
        AI_SERVICE_URL: 'https://ai.example.test',
        SEARCH_SERVICE_URL: 'https://search.example.test',
        JWT_SECRET: 'a-production-secret-that-is-long-enough',
        WORKER_ENABLED: 'true',
        RATE_LIMIT_ENABLED: 'true',
      }),
    );
    expect(good.isProduction).toBe(true);
  });

  it('names every environment variable in the contract', () => {
    const contractNames = ENV_CONTRACT.map((entry) => entry.name).sort();
    expect(contractNames).toEqual([...ENV_KEYS].sort());
    for (const entry of ENV_CONTRACT) {
      expect(entry.production.length, `${entry.name} has no production rule`).toBeGreaterThan(0);
    }
  });

  it('answers readiness per dependency and goes not-ready when Postgres is pulled', async () => {
    const ready = await app.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(200);
    const body = ready.json() as { status: string; checks: Record<string, { ok: boolean; detail?: string }> };
    expect(body.status).toBe('ready');
    expect(Object.keys(body.checks).sort()).toEqual([
      'ai_service',
      'postgres',
      'queue',
      'search_service',
      'storage',
    ]);
    expect(body.checks.postgres?.ok).toBe(true);
    expect(body.checks.queue?.ok).toBe(true);

    // A separate instance, so pulling its database does not disturb the rest.
    const doomed = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      queue: true,
      storage: new MemoryStorage(),
      search: new MemorySearch(),
      ai: createStubAiClient(),
    });
    await doomed.ready();

    try {
      const before = await doomed.inject({ method: 'GET', url: '/ready' });
      expect(before.statusCode).toBe(200);

      await doomed.db.end();

      const after = await doomed.inject({ method: 'GET', url: '/ready' });
      expect(after.statusCode).toBe(503);
      const pulled = after.json() as { status: string; checks: Record<string, { ok: boolean }> };
      expect(pulled.status).toBe('not_ready');
      expect(pulled.checks.postgres?.ok).toBe(false);

      // Liveness is a different question: the process is still serving.
      const live = await doomed.inject({ method: 'GET', url: '/health' });
      expect(live.statusCode).toBe(200);
    } finally {
      // The pool is already gone; closing again must not throw.
      await doomed.close().catch(() => undefined);
    }
  });

  it('puts the identifiers on the request log line', async () => {
    logLines.length = 0;

    const documentId = randomUUID();
    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Traced document', 'normal', $4)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, SEED_IDS.memberships.admin],
    );

    await app.inject({ method: 'GET', url: `/documents/${documentId}`, headers: headers() });
    // onResponse runs after the reply is handed back to inject.
    await new Promise((resolve) => setTimeout(resolve, 150));

    const line = logLines
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((entry) => {
        try {
          return JSON.parse(entry) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((entry) => entry?.msg === 'request_completed');

    expect(line, 'a request_completed line should be logged').toBeTruthy();
    expect(line?.request_id).toBeTruthy();
    expect(line?.workspace_id).toBe(SEED_IDS.workspace);
    expect(line?.user_id).toBe(SEED_IDS.users.admin);
    expect(line?.status_code).toBe(200);
    expect(typeof line?.duration_ms).toBe('number');
  });

  it('exposes the numbers, each with an alert threshold and an owner', async () => {
    const metrics = await app.inject({ method: 'GET', url: '/metrics', headers: headers() });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers['content-type']).toContain('text/plain');

    for (const entry of ALERT_THRESHOLDS) {
      expect(metrics.body, `${entry.metric} is not exposed`).toContain(entry.metric);
      expect(entry.owner.length).toBeGreaterThan(0);
      expect(entry.condition.length).toBeGreaterThan(0);
    }
    expect(metrics.body).toContain('# TYPE quotely_queue_depth gauge');

    const thresholds = await app.inject({
      method: 'GET',
      url: '/metrics/thresholds',
      headers: headers(),
    });
    expect((thresholds.json() as { thresholds: unknown[] }).thresholds).toHaveLength(
      ALERT_THRESHOLDS.length,
    );
  });

  it('lists and retries a failed run from the admin surface, and audits the retry', async () => {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const runId = randomUUID();
    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Stuck document', 'normal', $4)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/s/sha256/x', 'stuck.pdf', 'application/pdf',
               16, decode('00ff', 'hex'), $4)`,
      [SEED_IDS.workspace, versionId, documentId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, ended_at, error_text)
       VALUES ($1, $2, $3, $4, 1, 'ocr', 'failed', now(), 'stub failure')`,
      [SEED_IDS.workspace, runId, versionId, SEED_IDS.typeProfile],
    );
    await storage.put('workspaces/s/sha256/x', imageOnlyPdf('stuck'), 'application/pdf');

    const listed = await app.inject({
      method: 'GET',
      url: '/admin/processing-runs?state=failed',
      headers: headers(),
    });
    expect(listed.statusCode).toBe(200);
    const runs = (listed.json() as { runs: { id: string; document_id: string }[] }).runs;
    expect(runs.map((run) => run.id)).toContain(runId);

    const retried = await app.inject({
      method: 'POST',
      url: `/admin/processing-runs/${runId}/retry`,
      headers: { ...headers(), 'content-type': 'application/json' },
      payload: JSON.stringify({ reason: 'provider was down' }),
    });
    expect(retried.statusCode, retried.body).toBe(202);
    const retry = retried.json() as { job_id: string; version_id: string };
    expect(retry.job_id).toBeTruthy();

    const audit = await client.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_event
        WHERE workspace_id = $1 AND event_key = 'processing.retry_requested' AND version_id = $2`,
      [SEED_IDS.workspace, versionId],
    );
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0]?.details.reason).toBe('provider was down');

    // The retry opens its own attempt; the failed one is never rewritten.
    const attempts = await client.query<{ attempt_no: number; state: string }>(
      'SELECT attempt_no, state FROM processing_run WHERE version_id = $1 ORDER BY attempt_no',
      [versionId],
    );
    expect(attempts.rows[0]).toEqual({ attempt_no: 1, state: 'failed' });

    // The first retry produced a later attempt, so the old one is superseded.
    const second = await app.inject({
      method: 'POST',
      url: `/admin/processing-runs/${runId}/retry`,
      headers: { ...headers(), 'content-type': 'application/json' },
      payload: JSON.stringify({}),
    });
    expect(second.statusCode).toBe(409);
    // Either the retry's job is still in flight or it already produced a later
    // attempt; both mean this attempt is not retried twice.
    expect(['retry_in_flight', 'run_superseded']).toContain(
      (second.json() as { code: string }).code,
    );
  });

  it('refuses the admin surface to a member without workspace.manage', async () => {
    const memberLogin = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'member@quotely.local', password: PASSWORD },
    });
    const token = (memberLogin.json() as { access_token: string }).access_token;

    for (const [method, url] of [
      ['GET', '/admin/processing-runs'],
      ['GET', '/metrics'],
      ['GET', '/admin/review'],
    ] as const) {
      const response = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace },
      });
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('drains the queue on shutdown without losing or duplicating the job', async () => {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const bytes = imageOnlyPdf('drain');
    const fileRef = `workspaces/drain/sha256/${randomUUID()}`;

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Drain document', 'normal', $4)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, created_by)
       VALUES ($1, $2, $3, 1, 'upload', $4, 'drain.pdf', 'application/pdf', $5,
               decode('00ff', 'hex'), $6)`,
      [SEED_IDS.workspace, versionId, documentId, fileRef, bytes.length, SEED_IDS.memberships.admin],
    );

    const firstStorage = new MemoryStorage();
    await firstStorage.put(fileRef, bytes, 'application/pdf');
    const sharedSearch = new MemorySearch();

    const first = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl, WORKER_ENABLED: 'true' })),
      logger: false,
      queue: true,
      storage: firstStorage,
      search: sharedSearch,
      ai: createStubAiClient(),
    });
    await first.ready();

    await first.boss.send('document.process', {
      workspace_id: SEED_IDS.workspace,
      document_id: documentId,
      version_id: versionId,
    });

    const startedAt = Date.now();
    await first.close();
    const shutdownMs = Date.now() - startedAt;
    expect(shutdownMs, 'shutdown should be prompt').toBeLessThan(45_000);

    // The job is either finished or still queued; either way the next instance
    // processes the version exactly once.
    const second = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl, WORKER_ENABLED: 'true' })),
      logger: false,
      queue: true,
      storage: firstStorage,
      search: sharedSearch,
      ai: createStubAiClient(),
    });
    await second.ready();

    try {
      const deadline = Date.now() + 60_000;
      let states: string[] = [];
      while (Date.now() < deadline) {
        const rows = await client.query<{ state: string }>(
          'SELECT state FROM processing_run WHERE version_id = $1 ORDER BY attempt_no',
          [versionId],
        );
        states = rows.rows.map((row) => row.state);
        if (states.includes('succeeded')) break;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }

      expect(states).toContain('succeeded');
      // One attempt that succeeded, and nothing after it: no duplicate work.
      const attempts = await client.query<{ attempt_no: number; state: string }>(
        'SELECT attempt_no, state FROM processing_run WHERE version_id = $1 ORDER BY attempt_no',
        [versionId],
      );
      const succeeded = attempts.rows.filter((row) => row.state === 'succeeded');
      expect(succeeded).toHaveLength(1);
    } finally {
      await second.close();
    }
  }, 120_000);
});
