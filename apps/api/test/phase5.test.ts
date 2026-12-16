/**
 * Phase 5: smart search, against a real Postgres and the real HTTP stack.
 *
 * The vector half runs on an in-memory search service that ranks by cosine
 * similarity, so the merge and the permission rules are tested without Qdrant.
 *
 *   TEST_DATABASE_URL=postgres://quotely:quotely@localhost:5432/quotely_test npm test
 */

import { randomUUID } from 'node:crypto';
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

const ADMIN_EMAIL = 'admin@quotely.local';
const MEMBER_EMAIL = 'member@quotely.local';
const PASSWORD = 'Quotely-dev-2026!';
const QUERY = 'invoice total amount';

interface PassageSpec {
  text: string;
  pageNo?: number | null;
  sheetName?: string | null;
  cellRange?: string | null;
}

interface DocSpec {
  title: string;
  passages: PassageSpec[];
  vector: number[];
  visibility?: 'normal' | 'restricted';
  approvalState?: 'approved' | 'draft';
  published?: boolean;
  retired?: boolean;
}

describeWithDatabase('Phase 5: smart search', () => {
  let app: FastifyInstance;
  let client: Client;
  let adminToken: string;
  let memberToken: string;
  let adminHeaders: Record<string, string>;
  let memberHeaders: Record<string, string>;
  let queryVector: number[];
  const zeroVector = [0, 0, 0, 0, 0, 0, 0, 0];

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 5);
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

    adminToken = (await login(ADMIN_EMAIL)).access_token;
    memberToken = (await login(MEMBER_EMAIL)).access_token;
    adminHeaders = { authorization: `Bearer ${adminToken}`, 'x-workspace-id': SEED_IDS.workspace };
    memberHeaders = { authorization: `Bearer ${memberToken}`, 'x-workspace-id': SEED_IDS.workspace };

    const [vector] = await app.ai.embed([QUERY]);
    queryVector = vector as number[];
  });

  afterAll(async () => {
    await app?.close();
    await client?.end();
  });

  async function login(email: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password: PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as { access_token: string };
  }

  /** A document with one published (or draft) version and its passages. */
  async function makeDoc(spec: DocSpec): Promise<{ documentId: string; versionId: string; anchorIds: string[] }> {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const runId = randomUUID();
    const approvalState = spec.approvalState ?? 'approved';
    const published = spec.published ?? approvalState === 'approved';

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        SEED_IDS.workspace,
        documentId,
        SEED_IDS.documentType,
        spec.title,
        spec.visibility ?? 'normal',
        SEED_IDS.memberships.admin,
      ],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, document_date, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/x/sha256/z', 'doc.pdf', 'application/pdf',
               1024, decode('00ff', 'hex'), '2026-11-02', $4)`,
      [SEED_IDS.workspace, versionId, documentId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO version_control
         (workspace_id, version_id, document_id, approval_state, published_at, retired_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        SEED_IDS.workspace,
        versionId,
        documentId,
        approvalState,
        published ? new Date() : null,
        spec.retired ? new Date() : null,
      ],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, published_at)
       VALUES ($1, $2, $3, $4, 1, 'organized', 'succeeded', $5)`,
      [SEED_IDS.workspace, runId, versionId, SEED_IDS.typeProfile, published ? new Date() : null],
    );

    const anchorIds: string[] = [];
    for (const [index, passage] of spec.passages.entries()) {
      const anchorId = randomUUID();
      anchorIds.push(anchorId);
      await client.query(
        `INSERT INTO source_anchor
           (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, sheet_name,
            cell_range, passage, qdrant_point_id, text_byte_start, text_byte_length)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, $12)`,
        [
          SEED_IDS.workspace,
          anchorId,
          versionId,
          runId,
          index + 1,
          passage.sheetName ? 'sheet' : passage.pageNo ? 'page' : 'section',
          passage.pageNo ?? null,
          passage.sheetName ?? null,
          passage.cellRange ?? null,
          passage.text,
          randomUUID(),
          Buffer.byteLength(passage.text, 'utf8'),
        ],
      );
    }

    await app.searchService.replaceVersion(
      versionId,
      spec.passages.map((passage, index) => ({
        pointId: randomUUID(),
        anchorId: anchorIds[index] as string,
        workspaceId: SEED_IDS.workspace,
        versionId,
        documentId,
        chunkNo: index + 1,
        vector: spec.vector,
        locatorKind: passage.sheetName ? 'sheet' : passage.pageNo ? 'page' : 'section',
        pageNo: passage.pageNo ?? null,
        sheetName: passage.sheetName ?? null,
      })),
    );

    return { documentId, versionId, anchorIds };
  }

  async function search(
    payload: Record<string, unknown>,
    headers: Record<string, string> = memberHeaders,
  ) {
    return app.inject({ method: 'POST', url: '/search', headers, payload });
  }

  interface Result {
    document_id: string;
    document_version_id: string;
    document_title: string;
    anchor_id: string;
    locator_kind: string;
    page_no: number | null;
    sheet_name: string | null;
    cell_range: string | null;
    snippet: string;
    matched_by: string[];
    matching_passages: number;
    score: number;
  }

  it('merges the two halves and returns each document once', async () => {
    const both = await makeDoc({
      title: 'Both halves',
      passages: [{ text: 'the invoice total amount is 1150', pageNo: 2 }],
      vector: queryVector,
    });
    const keywordOnly = await makeDoc({
      title: 'Keyword only',
      passages: [{ text: 'rows of invoice total amount figures', sheetName: 'Sheet1', cellRange: 'A1:D12' }],
      vector: zeroVector,
    });
    const vectorOnly = await makeDoc({
      title: 'Vector only',
      passages: [{ text: 'quarterly figures for the vendor', pageNo: 3 }],
      vector: queryVector,
    });

    const response = await search({ query: QUERY });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { total: number; results: Result[] };

    const ids = body.results.map((result) => result.document_id);
    expect(ids).toContain(both.documentId);
    expect(ids).toContain(keywordOnly.documentId);
    expect(ids).toContain(vectorOnly.documentId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id === both.documentId)).toHaveLength(1);

    const merged = body.results.find((result) => result.document_id === both.documentId);
    expect(merged?.matched_by).toEqual(['keyword', 'vector']);
    expect(merged?.score).toBeGreaterThan(0);

    const keywordHit = body.results.find((result) => result.document_id === keywordOnly.documentId);
    expect(keywordHit?.matched_by).toEqual(['keyword']);

    const vectorHit = body.results.find((result) => result.document_id === vectorOnly.documentId);
    expect(vectorHit?.matched_by).toEqual(['vector']);
  });

  it('never lets a restricted document with no grant match, even at the top of the vector ranking', async () => {
    const restricted = await makeDoc({
      title: 'Restricted with no grant',
      visibility: 'restricted',
      passages: [{ text: 'invoice total amount classified', pageNo: 1 }],
      vector: queryVector,
    });

    const response = await search({ query: QUERY });
    const body = response.json() as { results: Result[] };
    expect(body.results.map((result) => result.document_id)).not.toContain(restricted.documentId);

    // The filter is what protects it: the service was never told it could answer from that version.
    const searchService = app.searchService as MemorySearch;
    expect(searchService.lastAllowedVersionIds ?? []).not.toContain(restricted.versionId);
  });

  it('never returns text from a draft, retired or unpublished version', async () => {
    const draft = await makeDoc({
      title: 'Draft',
      approvalState: 'draft',
      passages: [{ text: 'invoice total amount in a draft', pageNo: 1 }],
      vector: queryVector,
    });
    const retired = await makeDoc({
      title: 'Retired',
      retired: true,
      passages: [{ text: 'invoice total amount retired', pageNo: 1 }],
      vector: queryVector,
    });

    const response = await search({ query: QUERY });
    const body = response.json() as { results: Result[] };
    const ids = body.results.map((result) => result.document_id);
    expect(ids).not.toContain(draft.documentId);
    expect(ids).not.toContain(retired.documentId);

    const searchService = app.searchService as MemorySearch;
    const allowed = searchService.lastAllowedVersionIds ?? [];
    expect(allowed).not.toContain(draft.versionId);
    expect(allowed).not.toContain(retired.versionId);
  });

  it('returns every hit with the anchor that lands on its page or cell', async () => {
    const response = await search({ query: QUERY });
    const body = response.json() as { results: Result[] };

    const paged = body.results.find((result) => result.document_title === 'Both halves');
    expect(paged?.anchor_id).toBeTruthy();
    expect(paged?.document_version_id).toBeTruthy();
    expect(paged?.locator_kind).toBe('page');
    expect(paged?.page_no).toBe(2);

    const sheet = body.results.find((result) => result.document_title === 'Keyword only');
    expect(sheet?.locator_kind).toBe('sheet');
    expect(sheet?.sheet_name).toBe('Sheet1');
    expect(sheet?.cell_range).toBe('A1:D12');
    expect(sheet?.page_no).toBeNull();

    for (const result of body.results) {
      expect(result.anchor_id).toBeTruthy();
      expect(result.document_version_id).toBeTruthy();
      expect(result.page_no !== null || (result.sheet_name !== null && result.cell_range !== null)).toBe(true);
    }
  });

  it('shows a restricted document once a grant exists and hides it again when the grant is revoked', async () => {
    const granted = await makeDoc({
      title: 'Restricted with a grant',
      visibility: 'restricted',
      passages: [{ text: 'invoice total amount for the member', pageNo: 4 }],
      vector: queryVector,
    });
    const grantId = randomUUID();
    await client.query(
      `INSERT INTO document_grant (workspace_id, id, document_id, member_id)
       VALUES ($1, $2, $3, $4)`,
      [SEED_IDS.workspace, grantId, granted.documentId, SEED_IDS.memberships.member],
    );

    const withGrant = await search({ query: QUERY });
    expect((withGrant.json() as { results: Result[] }).results.map((r) => r.document_id)).toContain(
      granted.documentId,
    );

    await client.query('DELETE FROM document_grant WHERE workspace_id = $1 AND id = $2', [
      SEED_IDS.workspace,
      grantId,
    ]);

    const withoutGrant = await search({ query: QUERY });
    expect(
      (withoutGrant.json() as { results: Result[] }).results.map((r) => r.document_id),
    ).not.toContain(granted.documentId);
  });

  it('drops a snippet when the grant disappears while the search is running', async () => {
    const granted = await makeDoc({
      title: 'Grant revoked mid-request',
      visibility: 'restricted',
      passages: [{ text: 'invoice total amount mid request', pageNo: 5 }],
      vector: queryVector,
    });
    const grantId = randomUUID();
    await client.query(
      `INSERT INTO document_grant (workspace_id, id, document_id, role_id)
       VALUES ($1, $2, $3, $4)`,
      [SEED_IDS.workspace, grantId, granted.documentId, SEED_IDS.roles.workspaceMember],
    );

    const searchService = app.searchService as MemorySearch;
    searchService.onQuery = async () => {
      await client.query('DELETE FROM document_grant WHERE workspace_id = $1 AND id = $2', [
        SEED_IDS.workspace,
        grantId,
      ]);
    };

    try {
      const response = await search({ query: QUERY });
      const body = response.json() as { results: Result[] };
      expect(body.results.map((result) => result.document_id)).not.toContain(granted.documentId);
    } finally {
      searchService.onQuery = undefined;
    }
  });

  it('applies the scope filters to both halves', async () => {
    const inCollection = await makeDoc({
      title: 'In a collection',
      passages: [{ text: 'invoice total amount collected', pageNo: 1 }],
      vector: queryVector,
    });
    const collectionId = randomUUID();
    await client.query(
      `INSERT INTO collection (workspace_id, id, collection_kind, name, created_by)
       VALUES ($1, $2, 'case_file', 'Search scope', $3)`,
      [SEED_IDS.workspace, collectionId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO collection_document (workspace_id, collection_id, document_id, association_state)
       VALUES ($1, $2, $3, 'confirmed')`,
      [SEED_IDS.workspace, collectionId, inCollection.documentId],
    );

    const filtered = await search({ query: QUERY, filters: { collection_ids: [collectionId] } });
    const body = filtered.json() as { results: Result[] };
    expect(body.results.map((result) => result.document_id)).toEqual([inCollection.documentId]);

    const byDocument = await search({ query: QUERY, filters: { document_ids: [inCollection.documentId] } });
    expect((byDocument.json() as { results: Result[] }).results).toHaveLength(1);
  });

  it('paginates without changing the total', async () => {
    const first = await search({ query: QUERY, limit: 2, offset: 0 });
    const second = await search({ query: QUERY, limit: 2, offset: 2 });
    const firstBody = first.json() as { total: number; results: Result[] };
    const secondBody = second.json() as { total: number; results: Result[] };

    expect(firstBody.total).toBe(secondBody.total);
    expect(firstBody.results).toHaveLength(2);
    const overlap = firstBody.results
      .map((result) => result.anchor_id)
      .filter((anchorId) => secondBody.results.some((result) => result.anchor_id === anchorId));
    expect(overlap).toEqual([]);
  });

  it('refuses a caller without search.run and refuses an empty query', async () => {
    await client.query(
      `DELETE FROM member_role
        WHERE workspace_id = $1 AND member_id = $2 AND role_id = $3`,
      [SEED_IDS.workspace, SEED_IDS.memberships.member, SEED_IDS.roles.workspaceMember],
    );
    await client.query(
      `INSERT INTO member_role (workspace_id, member_id, role_id)
       VALUES ($1, $2, $3)`,
      [SEED_IDS.workspace, SEED_IDS.memberships.member, SEED_IDS.roles.auditor],
    );

    try {
      const denied = await search({ query: QUERY });
      expect(denied.statusCode).toBe(403);
      expect((denied.json() as { code: string }).code).toBe('forbidden');
    } finally {
      await client.query(
        `DELETE FROM member_role
          WHERE workspace_id = $1 AND member_id = $2 AND role_id = $3`,
        [SEED_IDS.workspace, SEED_IDS.memberships.member, SEED_IDS.roles.auditor],
      );
      await client.query(
        `INSERT INTO member_role (workspace_id, member_id, role_id)
         VALUES ($1, $2, $3)`,
        [SEED_IDS.workspace, SEED_IDS.memberships.member, SEED_IDS.roles.workspaceMember],
      );
    }

    const empty = await search({ query: '   ' });
    expect(empty.statusCode).toBe(400);

    const anonymous = await app.inject({
      method: 'POST',
      url: '/search',
      headers: { 'x-workspace-id': SEED_IDS.workspace },
      payload: { query: QUERY },
    });
    expect(anonymous.statusCode).toBe(401);
  });
});
