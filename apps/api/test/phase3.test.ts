/**
 * Phase 3 against a real Postgres. The AI service is the stub (synthetic OCR
 * and extraction) and the vector store is in memory; the queue, the retries,
 * the runs, the anchors, the fields and the HTTP surface are real.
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
import { processVersion } from '../src/services/pipeline.js';
import { MemoryStorage } from './memory-storage.js';
import { MemorySearch } from './memory-search.js';
import { imageOnlyPdf, multipartBody } from './multipart.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const ADMIN_EMAIL = 'admin@quotely.local';
const MEMBER_EMAIL = 'member@quotely.local';
const AUDITOR_EMAIL = 'auditor@quotely.local';
const AUDITOR_PASSWORD = 'auditor-password-1';
const PASSWORD = 'Quotely-dev-2026!';
const AUDITOR_USER = '00000000-0000-4000-8000-0000000007a1';
const AUDITOR_MEMBER = '00000000-0000-4000-8000-0000000007a2';

interface TokenPair {
  access_token: string;
}

describeWithDatabase('phase 3: the processing pipeline', () => {
  let client: Client;
  let app: FastifyInstance;
  let retryApp: FastifyInstance;
  const storage = new MemoryStorage();
  const search = new MemorySearch();
  const retryStorage = new MemoryStorage();
  const retrySearch = new MemorySearch();
  let adminToken = '';
  let auditorToken = '';

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 10).catch(() => []);
    await runUp(client);
    await seed(client);

    app = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      storage,
      search,
      ai: createStubAiClient(),
    });
    await app.ready();

    adminToken = (await login(app, ADMIN_EMAIL, PASSWORD)).access_token;

    // An auditor holds document.view and history.view, and nothing else:
    // no field.correct, which is what the correction test needs.
    const registered = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: AUDITOR_EMAIL, password: AUDITOR_PASSWORD, display_name: 'Auditor' },
    });
    expect(registered.statusCode).toBe(201);

    await client.query(
      `INSERT INTO user_account (id, auth_subject, email, display_name, status)
       VALUES ($1, 'local:auditor-placeholder', 'auditor-holder@quotely.local', 'holder', 'active')
       ON CONFLICT DO NOTHING`,
      [AUDITOR_USER],
    );
    await client.query(
      `INSERT INTO membership (workspace_id, id, user_id, status, joined_at)
       VALUES ($1, $2, $3, 'active', now())`,
      [SEED_IDS.workspace, AUDITOR_MEMBER, AUDITOR_USER],
    );
    await client.query(
      `INSERT INTO member_role (workspace_id, member_id, role_id) VALUES ($1, $2, $3)`,
      [SEED_IDS.workspace, AUDITOR_MEMBER, SEED_IDS.roles.auditor],
    );
    auditorToken = (await login(app, AUDITOR_EMAIL, AUDITOR_PASSWORD)).access_token;
  });

  afterAll(async () => {
    await retryApp?.close();
    await app?.close();
    await client?.end();
  });

  async function login(target: FastifyInstance, email: string, password: string): Promise<TokenPair> {
    const response = await target.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as TokenPair;
  }

  function headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  async function upload(
    target: FastifyInstance,
    token: string,
    marker: string,
    fields: { name: string; value: string }[] = [],
  ) {
    const body = multipartBody(
      {
        name: 'file',
        file: { buffer: imageOnlyPdf(marker), filename: `${marker}.pdf`, contentType: 'application/pdf' },
      },
      fields,
    );
    return target.inject({
      method: 'POST',
      url: `/workspaces/${SEED_IDS.workspace}/documents`,
      headers: { ...headers(token), ...body.headers },
      payload: body.payload,
    });
  }

  async function run(documentId: string, versionId: string, target: FastifyInstance = app) {
    return processVersion(
      {
        db: target.db,
        ai: target.ai,
        search: target.searchService,
        storage: target.storage,
        embeddingModel: 'stub',
      },
      { workspaceId: SEED_IDS.workspace, documentId, versionId },
    );
  }

  it('turns a scanned PDF into passages, anchors and fields, with positions and point ids', async () => {
    const uploaded = await upload(app, adminToken, 'pipeline-a', [
      { name: 'type_id', value: SEED_IDS.documentType },
    ]);
    expect(uploaded.statusCode).toBe(202);
    const { document_id: documentId, version_id: versionId } = uploaded.json() as {
      document_id: string;
      version_id: string;
    };

    const outcome = await run(documentId, versionId);
    expect(outcome.anchors).toBeGreaterThan(0);
    expect(outcome.fields).toBeGreaterThan(0);

    // Every field resolves to an anchor with a usable position.
    const unanchored = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM extracted_field f
         LEFT JOIN source_anchor a
           ON a.workspace_id = f.workspace_id AND a.id = f.anchor_id
        WHERE f.workspace_id = $1 AND f.version_id = $2
          AND (a.id IS NULL OR (a.page_no IS NULL AND a.sheet_name IS NULL))`,
      [SEED_IDS.workspace, versionId],
    );
    expect(Number(unanchored.rows[0]?.count)).toBe(0);

    const anchors = await client.query<{ id: string; qdrant_point_id: string | null; page_no: number | null }>(
      `SELECT id, qdrant_point_id, page_no FROM source_anchor
        WHERE workspace_id = $1 AND version_id = $2 ORDER BY chunk_no`,
      [SEED_IDS.workspace, versionId],
    );
    expect(anchors.rowCount).toBeGreaterThan(0);
    for (const anchor of anchors.rows) {
      expect(anchor.qdrant_point_id).toBeTruthy();
      expect([1, 2]).toContain(anchor.page_no);
      const indexed = search.anchors.get(anchor.id);
      expect(indexed, `anchor ${anchor.id} should be in the search index`).toBeTruthy();
      expect(indexed?.versionId).toBe(versionId);
      expect(indexed?.pointId).toBe(anchor.qdrant_point_id);
    }

    // The run records that it OCRed, and it is published.
    const runs = await client.query<{ state: string; pipeline_key: string; published_at: Date | null }>(
      `SELECT state, pipeline_key, published_at FROM processing_run
        WHERE workspace_id = $1 AND version_id = $2`,
      [SEED_IDS.workspace, versionId],
    );
    expect(runs.rowCount).toBe(1);
    expect(runs.rows[0]?.state).toBe('succeeded');
    expect(runs.rows[0]?.pipeline_key).toBe('organized');
    expect(runs.rows[0]?.published_at).toBeTruthy();
  });

  it('replaces the version output on a second run instead of duplicating it', async () => {
    const uploaded = await upload(app, adminToken, 'pipeline-idempotent', [
      { name: 'type_id', value: SEED_IDS.documentType },
    ]);
    const { document_id: documentId, version_id: versionId } = uploaded.json() as {
      document_id: string;
      version_id: string;
    };

    await run(documentId, versionId);
    const first = await counts(versionId);
    await run(documentId, versionId);
    const second = await counts(versionId);

    expect(second).toEqual(first);
    expect(first.anchors).toBeGreaterThan(0);
    expect(first.fields).toBeGreaterThan(0);

    // Two attempts, one set of output.
    const runs = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM processing_run WHERE workspace_id = $1 AND version_id = $2`,
      [SEED_IDS.workspace, versionId],
    );
    expect(Number(runs.rows[0]?.count)).toBe(2);
  });

  it('stops a run at OCR when the AI service fails, and keeps the error on the run', async () => {
    const uploaded = await upload(app, adminToken, 'pipeline-ocr-failure', [
      { name: 'type_id', value: SEED_IDS.documentType },
    ]);
    const { document_id: documentId, version_id: versionId } = uploaded.json() as {
      document_id: string;
      version_id: string;
    };

    const failing = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      queue: false,
      storage,
      search,
      ai: createStubAiClient({ failOcrTimes: 1 }),
    });
    await failing.ready();

    try {
      await expect(
        processVersion(
          { db: failing.db, ai: failing.ai, search: failing.searchService, storage: failing.storage, embeddingModel: 'stub' },
          { workspaceId: SEED_IDS.workspace, documentId, versionId },
        ),
      ).rejects.toThrow(/stub OCR failure/);

      const run = await client.query<{ state: string; pipeline_key: string; error_text: string | null }>(
        `SELECT state, pipeline_key, error_text FROM processing_run
          WHERE workspace_id = $1 AND version_id = $2 ORDER BY attempt_no DESC LIMIT 1`,
        [SEED_IDS.workspace, versionId],
      );
      expect(run.rows[0]?.state).toBe('failed');
      expect(run.rows[0]?.pipeline_key).toBe('ocr');
      expect(run.rows[0]?.error_text).toContain('stub OCR failure');

      // Nothing was written for a run that never got past OCR.
      expect(await counts(versionId)).toEqual({ anchors: 0, fields: 0 });
    } finally {
      await failing.close();
    }
  });

  it('shows the latest state and the failure reason on the document', async () => {
    const uploaded = await upload(app, adminToken, 'pipeline-state', [
      { name: 'type_id', value: SEED_IDS.documentType },
    ]);
    const { document_id: documentId, version_id: versionId } = uploaded.json() as {
      document_id: string;
      version_id: string;
    };

    const failing = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      queue: false,
      storage,
      search,
      ai: createStubAiClient({ failOcrTimes: 1 }),
    });
    await failing.ready();

    try {
      await processVersion(
        { db: failing.db, ai: failing.ai, search: failing.searchService, storage: failing.storage, embeddingModel: 'stub' },
        { workspaceId: SEED_IDS.workspace, documentId, versionId },
      ).catch(() => undefined);

      const detail = await app.inject({
        method: 'GET',
        url: `/documents/${documentId}`,
        headers: headers(adminToken),
      });
      expect(detail.statusCode).toBe(200);
      const body = detail.json() as {
        versions: { id: string; processing: { state: string; error_text: string | null; pipeline_key: string } | null }[];
      };
      const processing = body.versions.find((version) => version.id === versionId)?.processing;
      expect(processing?.state).toBe('failed');
      expect(processing?.pipeline_key).toBe('ocr');
      expect(processing?.error_text).toContain('stub OCR failure');

      const runs = await app.inject({
        method: 'GET',
        url: `/documents/${documentId}/versions/${versionId}/runs`,
        headers: headers(adminToken),
      });
      expect(runs.statusCode).toBe(200);
      expect((runs.json() as { runs: unknown[] }).runs).toHaveLength(1);
    } finally {
      await failing.close();
    }
  });

  it('keeps raw_value when a correction is made, and reads the corrected value back', async () => {
    const uploaded = await upload(app, adminToken, 'pipeline-correct', [
      { name: 'type_id', value: SEED_IDS.documentType },
    ]);
    const { document_id: documentId, version_id: versionId } = uploaded.json() as {
      document_id: string;
      version_id: string;
    };

    await run(documentId, versionId);

    const field = await client.query<{ id: string; raw_value: string; value_number: string | null }>(
      `SELECT id, raw_value, value_number FROM extracted_field
        WHERE workspace_id = $1 AND version_id = $2 AND field_key = 'total_amount'`,
      [SEED_IDS.workspace, versionId],
    );
    const target = field.rows[0];
    expect(target).toBeTruthy();

    // The auditor holds document.view but not field.correct.
    const denied = await app.inject({
      method: 'PATCH',
      url: `/extracted-fields/${target?.id}/correct`,
      headers: headers(auditorToken),
      payload: { value_number: 1300 },
    });
    expect(denied.statusCode).toBe(403);

    const corrected = await app.inject({
      method: 'PATCH',
      url: `/extracted-fields/${target?.id}/correct`,
      headers: headers(adminToken),
      payload: { value_number: 1300 },
    });
    expect(corrected.statusCode).toBe(200);
    expect(corrected.json()).toMatchObject({ review_state: 'corrected' });
    expect(JSON.stringify(corrected.json())).not.toContain('raw_value');

    const after = await client.query<{
      raw_value: string;
      value_number: string | null;
      reviewed_number: string | null;
      review_state: string;
      reviewed_by: string | null;
    }>(
      `SELECT raw_value, value_number, reviewed_number, review_state, reviewed_by
         FROM extracted_field WHERE workspace_id = $1 AND id = $2`,
      [SEED_IDS.workspace, target?.id],
    );
    const row = after.rows[0];
    expect(row?.raw_value).toBe(target?.raw_value);
    expect(row?.value_number).toBe(target?.value_number);
    expect(row?.reviewed_number).toBe('1300');
    expect(row?.review_state).toBe('corrected');
    expect(row?.reviewed_by).toBe(SEED_IDS.memberships.admin);

    // The API returns the effective value through the view.
    const fields = await app.inject({
      method: 'GET',
      url: `/documents/${documentId}/fields`,
      headers: headers(adminToken),
    });
    expect(fields.statusCode).toBe(200);
    const listed = (fields.json() as {
      fields: { field_key: string; value_source: string; effective_number: string | null }[];
    }).fields;
    const total = listed.find((entry) => entry.field_key === 'total_amount');
    expect(total?.value_source).toBe('reviewed');
    expect(total?.effective_number).toBe('1300');

    // Nothing still waiting in review is returned.
    expect(listed.every((entry) => entry.value_source === 'reviewed')).toBe(true);
  });

  it('classifies an unclassified upload, files it, and records the event', async () => {
    // No type_id at all: the upload is unclassified on purpose.
    const uploaded = await upload(app, adminToken, 'pipeline-unclassified');
    expect(uploaded.statusCode).toBe(202);
    const { document_id: documentId, version_id: versionId } = uploaded.json() as {
      document_id: string;
      version_id: string;
    };

    const before = await client.query<{ type_key: string }>(
      `SELECT t.type_key FROM document d JOIN document_type t
          ON t.workspace_id = d.workspace_id AND t.id = d.type_id
        WHERE d.workspace_id = $1 AND d.id = $2`,
      [SEED_IDS.workspace, documentId],
    );
    expect(before.rows[0]?.type_key).toBe('unclassified');

    const queued: string[] = [];
    const outcome = await processVersion(
      {
        db: app.db,
        ai: app.ai,
        search: app.searchService,
        storage: app.storage,
        embeddingModel: 'stub',
        enqueueReprocess: async (input) => {
          queued.push(input.versionId);
        },
      },
      { workspaceId: SEED_IDS.workspace, documentId, versionId },
    );

    expect(outcome.typeKey).toBe('invoice');
    expect(outcome.collectionId).toBeTruthy();
    // The attempt that classified ran with the empty profile, so the version is
    // queued again to be read with the type it now has.
    expect(queued).toEqual([versionId]);

    // That second pass, with the invoice profile, is what extracts the fields.
    const second = await run(documentId, versionId);
    expect(second.fields).toBeGreaterThan(0);
    expect(second.reprocessQueued).toBe(false);

    const after = await client.query<{ type_key: string }>(
      `SELECT t.type_key FROM document d JOIN document_type t
          ON t.workspace_id = d.workspace_id AND t.id = d.type_id
        WHERE d.workspace_id = $1 AND d.id = $2`,
      [SEED_IDS.workspace, documentId],
    );
    expect(after.rows[0]?.type_key).toBe('invoice');

    const placed = await client.query<{ collection_kind: string }>(
      `SELECT c.collection_kind
         FROM collection_document cd
         JOIN collection c ON c.workspace_id = cd.workspace_id AND c.id = cd.collection_id
        WHERE cd.workspace_id = $1 AND cd.document_id = $2`,
      [SEED_IDS.workspace, documentId],
    );
    expect(placed.rows[0]?.collection_kind).toBe('auto_organized');

    // One event per attempt that classified: the first run typed it, the
    // second confirmed the same type.
    const audit = await client.query<{ details: { type_key: string | null } }>(
      `SELECT details FROM audit_event
        WHERE workspace_id = $1 AND event_key = 'document.classified' AND document_id = $2
        ORDER BY occurred_at`,
      [SEED_IDS.workspace, documentId],
    );
    expect(audit.rowCount).toBeGreaterThanOrEqual(1);
    expect(audit.rows.at(-1)?.details.type_key).toBe('invoice');
  });

  it('gives every attempt its own run row when pg-boss retries a failing job', async () => {
    retryApp = await buildApp({
      config: loadConfig(
        validEnv({ DATABASE_URL: databaseUrl, WORKER_ENABLED: 'true', LOG_LEVEL: 'silent' }),
      ),
      logger: false,
      storage: retryStorage,
      search: retrySearch,
      // Fails the first two OCR calls, then succeeds.
      ai: createStubAiClient({ failOcrTimes: 2 }),
    });
    await retryApp.ready();

    // A document and version written straight into the database, with the bytes
    // already in storage, so exactly one job exists for this version.
    const documentId = '00000000-0000-4000-8000-0000000007b1';
    const versionId = '00000000-0000-4000-8000-0000000007b2';
    const pdf = imageOnlyPdf('pipeline-retry');
    const { createHash } = await import('node:crypto');
    const sha256 = createHash('sha256').update(pdf).digest('hex');
    const fileRef = `workspaces/${SEED_IDS.workspace}/sha256/${sha256}`;
    await retryStorage.put(fileRef, pdf, 'application/pdf');

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Retry document', 'normal', $4)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, created_by)
       VALUES ($1, $2, $3, 1, 'upload', $4, 'retry.pdf', 'application/pdf', $5, decode($6, 'hex'), $7)`,
      [
        SEED_IDS.workspace,
        versionId,
        documentId,
        fileRef,
        pdf.length,
        sha256,
        SEED_IDS.memberships.admin,
      ],
    );

    // singletonKey keeps a second send from queueing the same version twice, so
    // re-sending while nothing has run yet is safe.
    const sendJob = () =>
      retryApp.boss.send(
        'document.process',
        { workspace_id: SEED_IDS.workspace, document_id: documentId, version_id: versionId },
        { singletonKey: versionId, retryLimit: 2, retryDelay: 1, retryBackoff: false },
      );

    await sendJob();

    // pg-boss spaces retries out on its own schedule, so this waits rather than
    // assuming a delay; the assertion is about the attempt rows, not the clock.
    const deadline = Date.now() + 90_000;
    let runs: { attempt_no: number; state: string; error_text: string | null }[] = [];

    let lastSend = Date.now();
    while (Date.now() < deadline) {
      const result = await client.query<{ attempt_no: number; state: string; error_text: string | null }>(
        `SELECT attempt_no, state, error_text FROM processing_run
          WHERE workspace_id = $1 AND version_id = $2 ORDER BY attempt_no`,
        [SEED_IDS.workspace, versionId],
      );
      runs = result.rows;
      if (runs.length >= 3 && runs.some((run) => run.state === 'succeeded')) break;
      // A worker that has not picked the job up yet gets it offered again; the
      // singleton key means this can never produce a second job.
      if (runs.length === 0 && Date.now() - lastSend > 5_000) {
        await sendJob();
        lastSend = Date.now();
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }

    expect(runs.map((run) => run.attempt_no)).toEqual([1, 2, 3]);
    expect(runs[0]?.state).toBe('failed');
    expect(runs[1]?.state).toBe('failed');
    expect(runs[2]?.state).toBe('succeeded');
    expect(runs[0]?.error_text).toContain('stub OCR failure');
    expect(runs[1]?.error_text).toContain('stub OCR failure');

    // The successful attempt is the published one.
    const published = await client.query<{ attempt_no: number }>(
      `SELECT attempt_no FROM processing_run
        WHERE workspace_id = $1 AND version_id = $2 AND published_at IS NOT NULL`,
      [SEED_IDS.workspace, versionId],
    );
    expect(published.rows.map((row) => row.attempt_no)).toEqual([3]);
  }, 150_000);

  async function counts(versionId: string): Promise<{ anchors: number; fields: number }> {
    const anchors = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM source_anchor WHERE workspace_id = $1 AND version_id = $2`,
      [SEED_IDS.workspace, versionId],
    );
    const fields = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM extracted_field WHERE workspace_id = $1 AND version_id = $2`,
      [SEED_IDS.workspace, versionId],
    );
    return {
      anchors: Number(anchors.rows[0]?.count),
      fields: Number(fields.rows[0]?.count),
    };
  }
});
