/**
 * Phase 9: the hardening checks, each with its own test.
 *
 *   TEST_DATABASE_URL=postgres://quotely:quotely@localhost:5432/quotely_test npm test
 */

import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { runDown, runUp, seed, SEED_IDS } from '@quotely/db';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { signDownload } from '../src/lib/download-token.js';
import { REDACTED_PATHS, loggerOptions } from '../src/lib/logger.js';
import { createStubAiClient } from '../src/services/ai/index.js';
import { MemoryStorage } from './memory-storage.js';
import { MemorySearch } from './memory-search.js';
import { imageOnlyPdf, multipartBody } from './multipart.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const PASSWORD = 'Quotely-dev-2026!';
const here = path.dirname(fileURLToPath(import.meta.url));

describeWithDatabase('Phase 9: hardening', () => {
  let app: FastifyInstance;
  let client: Client;
  let storage: MemoryStorage;
  let adminToken: string;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 7);
    await runUp(client);
    await seed(client);

    storage = new MemoryStorage();
    app = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl, STORAGE_MAX_UPLOAD_BYTES: '4096' })),
      logger: false,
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

  function headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  it('refuses to rewrite the audit trail, even when write access is granted back', async () => {
    await client.query(
      `INSERT INTO audit_event (workspace_id, id, actor_kind, event_key, target_type, target_key)
       VALUES ($1, $2, 'system', 'security.test_event', 'workspace', '{}'::jsonb)`,
      [SEED_IDS.workspace, randomUUID()],
    );

    await expect(
      client.query(`UPDATE audit_event SET event_key = 'tampered' WHERE workspace_id = $1`, [
        SEED_IDS.workspace,
      ]),
    ).rejects.toThrow(/append only/);
    await expect(
      client.query('DELETE FROM audit_event WHERE workspace_id = $1', [SEED_IDS.workspace]),
    ).rejects.toThrow(/append only/);

    // Someone handing the privilege back must not be enough: the trigger is the
    // guarantee, the grant is the second lock.
    await client.query('GRANT UPDATE, DELETE ON audit_event TO PUBLIC');
    try {
      await expect(
        client.query(`UPDATE audit_event SET event_key = 'tampered' WHERE workspace_id = $1`, [
          SEED_IDS.workspace,
        ]),
      ).rejects.toThrow(/append only/);
      await expect(
        client.query('DELETE FROM audit_event WHERE workspace_id = $1', [SEED_IDS.workspace]),
      ).rejects.toThrow(/append only/);
    } finally {
      await client.query('REVOKE UPDATE, DELETE ON audit_event FROM PUBLIC');
    }
  });

  it('refuses an upload larger than the configured cap', async () => {
    const big = Buffer.concat([imageOnlyPdf('too-big'), Buffer.alloc(8192, 0x20)]);
    const body = multipartBody(
      { name: 'file', file: { buffer: big, filename: 'big.pdf', contentType: 'application/pdf' } },
      [{ name: 'type_id', value: SEED_IDS.documentType }],
    );

    const response = await app.inject({
      method: 'POST',
      url: `/workspaces/${SEED_IDS.workspace}/documents`,
      headers: { ...headers(adminToken), ...body.headers },
      payload: body.payload,
    });

    expect(response.statusCode).toBe(413);
  });

  it('answers 429 once a client goes past the auth rate limit', async () => {
    const limited = await buildApp({
      config: loadConfig(
        validEnv({
          DATABASE_URL: databaseUrl,
          RATE_LIMIT_ENABLED: 'true',
          RATE_LIMIT_AUTH_MAX: '3',
        }),
      ),
      logger: false,
      queue: false,
      storage,
      search: new MemorySearch(),
      ai: createStubAiClient(),
    });
    await limited.ready();

    try {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await limited.inject({
          method: 'POST',
          url: '/auth/login',
          payload: { email: 'nobody@example.test', password: 'wrong-password' },
        });
        statuses.push(response.statusCode);
        if (attempt === 4) {
          expect(response.headers['retry-after']).toBeTruthy();
          expect((response.json() as { code: string }).code).toBe('rate_limited');
        }
      }
      expect(statuses.slice(0, 3).every((status) => status !== 429)).toBe(true);
      expect(statuses.slice(3)).toEqual([429, 429]);
    } finally {
      await limited.close();
    }
  });

  it('serves bytes only through a short-lived signed link', async () => {
    const pdf = imageOnlyPdf('signed-download');
    const body = multipartBody(
      { name: 'file', file: { buffer: pdf, filename: 'signed.pdf', contentType: 'application/pdf' } },
      [{ name: 'type_id', value: SEED_IDS.documentType }],
    );
    const uploaded = await app.inject({
      method: 'POST',
      url: `/workspaces/${SEED_IDS.workspace}/documents`,
      headers: { ...headers(adminToken), ...body.headers },
      payload: body.payload,
    });
    expect(uploaded.statusCode).toBe(202);
    const { document_id: documentId, version_id: versionId } = uploaded.json() as {
      document_id: string;
      version_id: string;
    };

    const link = await app.inject({
      method: 'GET',
      url: `/documents/${documentId}/versions/${versionId}/download`,
      headers: headers(adminToken),
    });
    expect(link.statusCode).toBe(200);
    const signed = link.json() as { url: string; expires_at: string; expires_in_seconds: number };
    expect(signed.expires_in_seconds).toBeLessThanOrEqual(3600);

    const content = await app.inject({ method: 'GET', url: signed.url });
    expect(content.statusCode).toBe(200);
    expect(content.headers['content-type']).toBe('application/pdf');
    expect(content.rawPayload.equals(pdf)).toBe(true);

    const forged = await app.inject({
      method: 'GET',
      url: `/documents/${documentId}/versions/${versionId}/content?token=not-a-real-token`,
    });
    expect(forged.statusCode).toBe(403);

    const expiredToken = signDownload(app.config.JWT_SECRET, {
      workspaceId: SEED_IDS.workspace,
      documentId,
      versionId,
      expiresAt: Date.now() - 1000,
    });
    const expired = await app.inject({
      method: 'GET',
      url: `/documents/${documentId}/versions/${versionId}/content?token=${encodeURIComponent(expiredToken)}`,
    });
    expect(expired.statusCode).toBe(403);

    // The link is signed for one version: a token for another version is no use.
    const otherToken = signDownload(app.config.JWT_SECRET, {
      workspaceId: SEED_IDS.workspace,
      documentId,
      versionId: randomUUID(),
      expiresAt: Date.now() + 60_000,
    });
    const other = await app.inject({
      method: 'GET',
      url: `/documents/${documentId}/versions/${versionId}/content?token=${encodeURIComponent(otherToken)}`,
    });
    expect(other.statusCode).toBe(404);
  });

  it('censores secrets in the log configuration', () => {
    const options = loggerOptions('info');
    for (const path of [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.token',
      '*.access_token',
      '*.refresh_token',
    ]) {
      expect(REDACTED_PATHS).toContain(path);
    }
    expect(options.redact.censor).toBe('[redacted]');
  });

  it('never builds SQL by interpolating a value', () => {
    const root = path.resolve(here, '../src');
    const offenders: string[] = [];
    const SQL = /\b(SELECT|INSERT\s+INTO|UPDATE\s+[a-z_]+\s+SET|DELETE\s+FROM|FROM\s+[a-z_]+\s|JOIN\s+[a-z_]+\s)/i;

    const walk = (directory: string) => {
      for (const entry of readdirSync(directory)) {
        const full = path.join(directory, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
          continue;
        }
        if (!full.endsWith('.ts')) continue;

        const source = readFileSync(full, 'utf8');
        for (const statement of source.matchAll(/`([^`]*)`/gs)) {
          const text = statement[1] ?? '';
          if (!SQL.test(text)) continue;
          for (const match of text.matchAll(/\$\{([^}]+)\}/g)) {
            const expression = (match[1] ?? '').trim();
            // A column list built from a constant is an identifier the code
            // chose. Anything else would be data in a string, which is what
            // bind parameters are for.
            if (/^[A-Z][A-Z0-9_]*$/.test(expression)) continue;
            // A pg-boss schema name is an identifier, never data: config only
            // accepts ^[a-z_][a-z0-9_]*$ for it, so it cannot carry a quote.
            if (/^schema$/.test(expression)) continue;
            offenders.push(`${path.relative(root, full)}: ${expression}`);
          }
        }
      }
    };

    walk(root);
    expect(offenders).toEqual([]);
  });
});
