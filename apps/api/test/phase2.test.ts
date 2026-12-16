/**
 * Phase 2 against a real Postgres, the real pg-boss queue and the real HTTP
 * stack. Storage is an in-memory stand-in by default; set TEST_S3=1 with a
 * running bucket to exercise the S3 client instead.
 *
 *   TEST_DATABASE_URL=postgres://quotely:quotely@localhost:5432/quotely_test npm test
 */

import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { runDown, runUp, seed, SEED_IDS } from '@quotely/db';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { objectKeyFor } from '../src/lib/storage.js';
import { MemoryStorage } from './memory-storage.js';
import { fakeExecutable, imageOnlyPdf, multipartBody, pngBytes } from './multipart.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const ADMIN_EMAIL = 'admin@quotely.local';
const MEMBER_EMAIL = 'member@quotely.local';
const PASSWORD = 'Quotely-dev-2026!';
const QUEUE = 'document.process';

interface TokenPair {
  access_token: string;
  refresh_token: string;
}

describeWithDatabase('phase 2: document management and storage', () => {
  let client: Client;
  let app: FastifyInstance;
  let smallApp: FastifyInstance;
  const storage = new MemoryStorage();
  let adminToken = '';
  let memberToken = '';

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
    });
    await app.ready();

    // A second app with a 1 KiB ceiling, for the size-limit case only.
    smallApp = await buildApp({
      config: loadConfig(
        validEnv({ DATABASE_URL: databaseUrl, STORAGE_MAX_UPLOAD_BYTES: '1024' }),
      ),
      logger: false,
      queue: false,
      storage,
    });
    await smallApp.ready();

    adminToken = (await login(ADMIN_EMAIL)).access_token;
    memberToken = (await login(MEMBER_EMAIL)).access_token;
  });

  afterAll(async () => {
    await smallApp?.close();
    await app?.close();
    await client?.end();
  });

  async function login(email: string): Promise<TokenPair> {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as TokenPair;
  }

  function headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  async function upload(
    token: string,
    file: { buffer: Buffer; filename: string; contentType: string },
    fields: { name: string; value: string }[],
    target: FastifyInstance = app,
  ) {
    const body = multipartBody({ name: 'file', file }, fields);
    return target.inject({
      method: 'POST',
      url: `/workspaces/${SEED_IDS.workspace}/documents`,
      headers: { ...headers(token), ...body.headers },
      payload: body.payload,
    });
  }

  const typeId = SEED_IDS.documentType;

  it('accepts an image-only PDF, stores it, records it and enqueues one job', async () => {
    const pdf = imageOnlyPdf('invoice-1');
    const startedAt = Date.now();

    const response = await upload(adminToken, {
      buffer: pdf,
      filename: 'scan.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }, { name: 'title', value: 'Scanned invoice' }]);

    const elapsed = Date.now() - startedAt;
    expect(response.statusCode).toBe(202);
    expect(elapsed).toBeLessThan(1000);

    const body = response.json() as {
      document_id: string;
      version_id: string;
      job_id: string | null;
      sha256: string;
      revision_no: number;
    };
    expect(body.job_id).toBeTruthy();
    expect(body.revision_no).toBe(1);
    expect(response.headers.location).toBe(`/documents/${body.document_id}`);

    const version = await client.query<{ file_ref: string; sha256: Buffer; media_type: string }>(
      `SELECT file_ref, sha256, media_type FROM document_version
        WHERE workspace_id = $1 AND id = $2`,
      [SEED_IDS.workspace, body.version_id],
    );
    expect(version.rows[0]?.sha256.toString('hex')).toBe(body.sha256);
    expect(version.rows[0]?.media_type).toBe('application/pdf');

    // Content addressed: the key is the hash, so these bytes cannot be replaced.
    const expectedKey = objectKeyFor(SEED_IDS.workspace, body.sha256);
    expect(version.rows[0]?.file_ref).toBe(expectedKey);
    expect(storage.objects.has(expectedKey)).toBe(true);
    expect(storage.objects.get(expectedKey)?.body.equals(pdf)).toBe(true);

    const jobs = await client.query<{ id: string; singleton_key: string }>(
      `SELECT id, singleton_key FROM pgboss.job WHERE name = $1 AND singleton_key = $2`,
      [QUEUE, body.version_id],
    );
    expect(jobs.rowCount).toBe(1);
    expect(jobs.rows[0]?.id).toBe(body.job_id);
  });

  it('refuses the same bytes twice and names the document that already has them', async () => {
    const pdf = imageOnlyPdf('invoice-1');

    const response = await upload(adminToken, {
      buffer: pdf,
      filename: 'scan-again.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }]);

    expect(response.statusCode).toBe(409);
    const body = response.json() as { code: string; details: { document_id: string } };
    expect(body.code).toBe('duplicate_document');
    expect(body.details.document_id).toBeTruthy();

    const digest = createHash('sha256').update(pdf).digest('hex');
    const blobs = [...storage.objects.keys()].filter((key) => key.endsWith(digest));
    expect(blobs).toHaveLength(1);
  });

  it('refuses a renamed executable and writes nothing', async () => {
    const before = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM document`);

    const response = await upload(adminToken, {
      buffer: fakeExecutable(),
      filename: 'invoice.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }]);

    expect(response.statusCode).toBe(415);
    const body = response.json() as { code: string; message: string };
    expect(body.code).toBe('unsupported_file_type');
    expect(body.message).toContain('executable');

    const after = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM document`);
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
  });

  it('refuses content that does not match the type it was sent as', async () => {
    const response = await upload(adminToken, {
      buffer: pngBytes(),
      filename: 'picture.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }]);

    expect(response.statusCode).toBe(415);
    expect((response.json() as { code: string }).code).toBe('file_type_mismatch');
  });

  it('refuses a file over the size limit before anything is written', async () => {
    const big = Buffer.concat([imageOnlyPdf('big'), Buffer.alloc(4096, 0x20)]);
    const body = multipartBody(
      { name: 'file', file: { buffer: big, filename: 'big.pdf', contentType: 'application/pdf' } },
      [{ name: 'type_id', value: typeId }],
    );

    const response = await smallApp.inject({
      method: 'POST',
      url: `/workspaces/${SEED_IDS.workspace}/documents`,
      headers: { ...headers(adminToken), ...body.headers },
      payload: body.payload,
    });

    expect(response.statusCode).toBe(413);
    expect((response.json() as { code: string }).code).toBe('file_too_large');
  });

  it('refuses an upload from a member without document.upload', async () => {
    const response = await upload(memberToken, {
      buffer: imageOnlyPdf('member-upload'),
      filename: 'mine.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }]);

    expect(response.statusCode).toBe(403);
  });

  it('keeps every type profile revision readable', async () => {
    const denied = await app.inject({
      method: 'POST',
      url: '/document-types',
      headers: headers(memberToken),
      payload: { type_key: 'receipt', name: 'Receipt' },
    });
    expect(denied.statusCode).toBe(403);

    const created = await app.inject({
      method: 'POST',
      url: '/document-types',
      headers: headers(adminToken),
      payload: { type_key: 'receipt', name: 'Receipt' },
    });
    expect(created.statusCode).toBe(201);
    const type = created.json() as { id: string };

    const first = await app.inject({
      method: 'POST',
      url: `/document-types/${type.id}/profiles`,
      headers: headers(adminToken),
      payload: { field_schema: { fields: [{ key: 'merchant', type: 'text' }] } },
    });
    expect(first.statusCode).toBe(201);
    expect((first.json() as { revision_no: number }).revision_no).toBe(1);

    const second = await app.inject({
      method: 'POST',
      url: `/document-types/${type.id}/profiles`,
      headers: headers(adminToken),
      payload: { field_schema: { fields: [{ key: 'merchant', type: 'text' }, { key: 'total', type: 'number' }] } },
    });
    expect(second.statusCode).toBe(201);
    expect((second.json() as { revision_no: number }).revision_no).toBe(2);

    const oldRevision = await app.inject({
      method: 'GET',
      url: `/document-types/${type.id}/profiles?revision_no=1`,
      headers: headers(adminToken),
    });
    expect(oldRevision.statusCode).toBe(200);
    const profiles = (oldRevision.json() as { profiles: { revision_no: number; field_schema: unknown }[] }).profiles;
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.revision_no).toBe(1);
    expect(JSON.stringify(profiles[0]?.field_schema)).toContain('merchant');
  });

  it('nests collections, pins the verified version and does not inherit it on a later one', async () => {
    const parent = await app.inject({
      method: 'POST',
      url: '/collections',
      headers: headers(adminToken),
      payload: { collection_kind: 'case_file', name: 'Purchase file', reference_code: 'PO-1001' },
    });
    expect(parent.statusCode).toBe(201);
    const parentId = (parent.json() as { id: string }).id;

    const child = await app.inject({
      method: 'POST',
      url: '/collections',
      headers: headers(adminToken),
      payload: { collection_kind: 'case_file', name: 'Invoices', parent_id: parentId },
    });
    expect(child.statusCode).toBe(201);
    const collectionId = (child.json() as { id: string }).id;

    const uploaded = await upload(adminToken, {
      buffer: imageOnlyPdf('collection-doc'),
      filename: 'col.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }, { name: 'collection_id', value: collectionId }]);
    expect(uploaded.statusCode).toBe(202);
    const documentId = (uploaded.json() as { document_id: string }).document_id;
    const versionId = (uploaded.json() as { version_id: string }).version_id;

    const verified = await app.inject({
      method: 'PUT',
      url: `/collections/${collectionId}/documents/${documentId}/verify`,
      headers: headers(adminToken),
      payload: {},
    });
    expect(verified.statusCode).toBe(200);
    expect((verified.json() as { verified_version_id: string }).verified_version_id).toBe(versionId);

    // A second revision of the same document, as the pipeline will write it.
    const laterVersionId = '00000000-0000-4000-8000-0000000009f1';
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, created_by)
       VALUES ($1, $2, $3, 2, 'upload', 'workspaces/x/sha256/later', 'col-v2.pdf',
               'application/pdf', 2048, decode('beef', 'hex'), $4)`,
      [SEED_IDS.workspace, laterVersionId, documentId, SEED_IDS.memberships.admin],
    );

    const detail = await app.inject({
      method: 'GET',
      url: `/collections/${collectionId}`,
      headers: headers(adminToken),
    });
    expect(detail.statusCode).toBe(200);
    const entry = (detail.json() as {
      documents: { document_id: string; verified_version_id: string; verified_revision_no: number }[];
    }).documents.find((row) => row.document_id === documentId);

    expect(entry?.verified_version_id).toBe(versionId);
    expect(entry?.verified_revision_no).toBe(1);
  });

  it('links two documents and refuses a duplicate or a self link', async () => {
    const first = await upload(adminToken, {
      buffer: imageOnlyPdf('link-a'),
      filename: 'a.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }]);
    const second = await upload(adminToken, {
      buffer: imageOnlyPdf('link-b'),
      filename: 'b.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }]);

    const fromId = (first.json() as { document_id: string }).document_id;
    const toId = (second.json() as { document_id: string }).document_id;

    const created = await app.inject({
      method: 'POST',
      url: `/documents/${fromId}/links`,
      headers: headers(adminToken),
      payload: { to_document_id: toId, link_kind: 'supersedes' },
    });
    expect(created.statusCode).toBe(201);

    const duplicate = await app.inject({
      method: 'POST',
      url: `/documents/${fromId}/links`,
      headers: headers(adminToken),
      payload: { to_document_id: toId, link_kind: 'supersedes' },
    });
    expect(duplicate.statusCode).toBe(409);

    const self = await app.inject({
      method: 'POST',
      url: `/documents/${fromId}/links`,
      headers: headers(adminToken),
      payload: { to_document_id: fromId, link_kind: 'references' },
    });
    expect(self.statusCode).toBe(400);

    const listed = await app.inject({
      method: 'GET',
      url: `/documents/${fromId}/links`,
      headers: headers(adminToken),
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { links: unknown[] }).links).toHaveLength(1);
  });

  it('never shows a restricted document in the list without a grant', async () => {
    const uploaded = await upload(adminToken, {
      buffer: imageOnlyPdf('restricted-one'),
      filename: 'secret.pdf',
      contentType: 'application/pdf',
    }, [
      { name: 'type_id', value: typeId },
      { name: 'visibility', value: 'restricted' },
    ]);
    expect(uploaded.statusCode).toBe(202);
    const documentId = (uploaded.json() as { document_id: string }).document_id;

    const asMember = await app.inject({
      method: 'GET',
      url: '/documents?limit=200',
      headers: headers(memberToken),
    });
    expect(asMember.statusCode).toBe(200);
    const memberList = (asMember.json() as { documents: { id: string }[] }).documents;
    expect(memberList.some((document) => document.id === documentId)).toBe(false);

    // Restricted means restricted: a grant is what opens it, for an
    // administrator too. Nothing in the decision gives a role a bypass.
    const asAdmin = await app.inject({
      method: 'GET',
      url: '/documents?limit=200',
      headers: headers(adminToken),
    });
    expect((asAdmin.json() as { documents: { id: string }[] }).documents.some((d) => d.id === documentId)).toBe(false);

    await app.inject({
      method: 'POST',
      url: `/documents/${documentId}/grants`,
      headers: headers(adminToken),
      payload: { member_id: SEED_IDS.memberships.member },
    });

    const afterGrant = await app.inject({
      method: 'GET',
      url: '/documents?limit=200',
      headers: headers(memberToken),
    });
    expect((afterGrant.json() as { documents: { id: string }[] }).documents.some((d) => d.id === documentId)).toBe(true);
  });

  it('archives instead of deleting, and the archive keeps every row', async () => {
    const uploaded = await upload(adminToken, {
      buffer: imageOnlyPdf('archive-me'),
      filename: 'archive.pdf',
      contentType: 'application/pdf',
    }, [{ name: 'type_id', value: typeId }]);
    const documentId = (uploaded.json() as { document_id: string }).document_id;

    const denied = await app.inject({
      method: 'PATCH',
      url: `/documents/${documentId}/archive`,
      headers: headers(memberToken),
    });
    expect(denied.statusCode).toBe(403);

    const archived = await app.inject({
      method: 'PATCH',
      url: `/documents/${documentId}/archive`,
      headers: headers(adminToken),
    });
    expect(archived.statusCode).toBe(200);
    expect((archived.json() as { archived_at: string }).archived_at).toBeTruthy();

    const active = await app.inject({
      method: 'GET',
      url: '/documents?limit=200',
      headers: headers(adminToken),
    });
    expect((active.json() as { documents: { id: string }[] }).documents.some((d) => d.id === documentId)).toBe(false);

    const archivedList = await app.inject({
      method: 'GET',
      url: '/documents?status=archived&limit=200',
      headers: headers(adminToken),
    });
    expect((archivedList.json() as { documents: { id: string }[] }).documents.some((d) => d.id === documentId)).toBe(true);

    // Still readable, versions and all, and the audit row is there.
    const detail = await app.inject({
      method: 'GET',
      url: `/documents/${documentId}`,
      headers: headers(adminToken),
    });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as { versions: unknown[] }).versions).toHaveLength(1);

    const audit = await client.query(
      `SELECT id FROM audit_event
        WHERE workspace_id = $1 AND event_key = 'document.archived' AND document_id = $2`,
      [SEED_IDS.workspace, documentId],
    );
    expect(audit.rowCount).toBe(1);

    const versions = await client.query(
      `SELECT id FROM document_version WHERE workspace_id = $1 AND document_id = $2`,
      [SEED_IDS.workspace, documentId],
    );
    expect(versions.rowCount).toBe(1);
  });
});
