/**
 * Phase 9: the performance pass.
 *
 * A seeded dataset of realistic size, the three hot paths timed, the numbers
 * printed, and a ceiling per path so a regression fails the build.
 *
 *   TEST_DATABASE_URL=postgres://quotely:quotely@localhost:5432/quotely_test npm test
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { runDown, runUp, seed, SEED_IDS } from '@quotely/db';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createStubAiClient } from '../src/services/ai/index.js';
import { MemoryStorage } from './memory-storage.js';
import { MemorySearch } from './memory-search.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const PASSWORD = 'Quotely-dev-2026!';
const DOCUMENTS = 200;
const ANCHORS_PER_DOCUMENT = 2;
const SAMPLES = 25;

/** Ceilings for p95 on a laptop-class machine with no tuning. */
const CEILING_MS = {
  search: 500,
  list: 500,
  detail: 250,
};

function p95(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return Number((sorted[index] ?? 0).toFixed(1));
}

describeWithDatabase('Phase 9: performance', () => {
  let app: FastifyInstance;
  let client: Client;
  let token: string;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 7);
    await runUp(client);
    await seed(client);

    app = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      queue: false,
      storage: new MemoryStorage(),
      search: new MemorySearch(),
      ai: createStubAiClient(),
    });
    await app.ready();

    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'admin@quotely.local', password: PASSWORD },
    });
    token = (login.json() as { access_token: string }).access_token;

    await seedDocuments();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await client?.end();
  });

  function headers(): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  /** The dataset: published documents with passages, sized like a real workspace. */
  async function seedDocuments() {
    const workspaceId = SEED_IDS.workspace;

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       SELECT $1, ('00000000-0000-4000-9000-' || lpad(i::text, 12, '0'))::uuid, $2,
              'Perf document ' || i, 'normal', $3
         FROM generate_series(1, $4::int) i`,
      [workspaceId, SEED_IDS.documentType, SEED_IDS.memberships.admin, DOCUMENTS],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, document_date, created_by)
       SELECT $1, ('00000000-0000-4000-9001-' || lpad(i::text, 12, '0'))::uuid,
              ('00000000-0000-4000-9000-' || lpad(i::text, 12, '0'))::uuid,
              1, 'upload', 'workspaces/perf/sha256/' || i, 'perf.pdf', 'application/pdf',
              1024, decode(md5(i::text), 'hex'), '2026-10-01', $2
         FROM generate_series(1, $3::int) i`,
      [workspaceId, SEED_IDS.memberships.admin, DOCUMENTS],
    );
    await client.query(
      `INSERT INTO version_control (workspace_id, version_id, document_id, approval_state, published_at)
       SELECT $1, ('00000000-0000-4000-9001-' || lpad(i::text, 12, '0'))::uuid,
              ('00000000-0000-4000-9000-' || lpad(i::text, 12, '0'))::uuid, 'approved', now()
         FROM generate_series(1, $2::int) i`,
      [workspaceId, DOCUMENTS],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, published_at)
       SELECT $1, ('00000000-0000-4000-9002-' || lpad(i::text, 12, '0'))::uuid,
              ('00000000-0000-4000-9001-' || lpad(i::text, 12, '0'))::uuid, $2, 1,
              'organized', 'succeeded', now()
         FROM generate_series(1, $3::int) i`,
      [workspaceId, SEED_IDS.typeProfile, DOCUMENTS],
    );
    await client.query(
      `INSERT INTO source_anchor
         (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, passage,
          qdrant_point_id, text_byte_start, text_byte_length)
       SELECT $1,
              ('00000000-0000-4000-9003-' || lpad((i * 10 + c)::text, 12, '0'))::uuid,
              ('00000000-0000-4000-9001-' || lpad(i::text, 12, '0'))::uuid,
              ('00000000-0000-4000-9002-' || lpad(i::text, 12, '0'))::uuid,
              c, 'page', c,
              'invoice total amount for vendor ' || i || ' chunk ' || c || ' with the usual terms',
              gen_random_uuid(), 0, 80
         FROM generate_series(1, $2::int) i
         CROSS JOIN generate_series(1, $3::int) c`,
      [workspaceId, DOCUMENTS, ANCHORS_PER_DOCUMENT],
    );
    await client.query('ANALYZE');
  }

  async function time(request: () => Promise<unknown>): Promise<number[]> {
    const timings: number[] = [];
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const started = process.hrtime.bigint();
      await request();
      timings.push(Number(process.hrtime.bigint() - started) / 1_000_000);
    }
    return timings;
  }

  it('meets the p95 targets for search, the document list and one document', async () => {
    const search = await time(async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/search',
        headers: { ...headers(), 'content-type': 'application/json' },
        payload: JSON.stringify({ query: 'invoice total amount', limit: 20 }),
      });
      expect(response.statusCode).toBe(200);
    });

    const list = await time(async () => {
      const response = await app.inject({ method: 'GET', url: '/documents', headers: headers() });
      expect(response.statusCode).toBe(200);
    });

    const oneDocument = '00000000-0000-4000-9000-000000000007';
    const detail = await time(async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/documents/${oneDocument}`,
        headers: headers(),
      });
      expect(response.statusCode).toBe(200);
    });

    const measured = {
      'search (200 documents, 400 passages)': p95(search),
      'document list': p95(list),
      'document detail': p95(detail),
    };
    // The numbers are part of the test output on purpose: a build log records them.
    console.log(
      ['Phase 9 p95, milliseconds:', ...Object.entries(measured).map(([name, value]) => `  ${name}: ${value}`)].join('\n'),
    );

    expect(measured['search (200 documents, 400 passages)']).toBeLessThan(CEILING_MS.search);
    expect(measured['document list']).toBeLessThan(CEILING_MS.list);
    expect(measured['document detail']).toBeLessThan(CEILING_MS.detail);
  }, 120_000);
});
