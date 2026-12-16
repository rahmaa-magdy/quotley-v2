/**
 * Phase 8: document generation (report, comparison, timeline), against a real
 * Postgres and the real HTTP stack, with the AI service stubbed.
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
import type { AiServiceClient, GeneratedClaim } from '../src/services/ai/types.js';
import { MemoryStorage } from './memory-storage.js';
import { MemorySearch } from './memory-search.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const PASSWORD = 'Quotely-dev-2026!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$CleX8A2UT1xyW/dOOJ0bSQ$nxDEblDVzgVea9Fn9hH2lnu1Vy9MAse8m7mnOiSId6I';

interface Fixture {
  documentId: string;
  versionId: string;
  anchorId: string;
}

interface Claim {
  id: string;
  ordinal: number;
  body: string;
  support_state: string;
  citations: { anchor_id: string; document_version_id: string }[];
}

interface Output {
  id: string;
  output_kind: string;
  template_key: string | null;
  lifecycle: string;
  prompt: string;
  inputs: { document_version_id: string; processing_run_id: string }[];
  claims: Claim[];
  result_version_id: string | null;
}

describeWithDatabase('Phase 8: document generation', () => {
  let app: FastifyInstance;
  let client: Client;
  let storage: MemoryStorage;
  let search: MemorySearch;
  let adminToken: string;
  let memberToken: string;
  let reviewerToken: string;
  let queryVector: number[];
  let collectionId: string;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 7);
    await runUp(client);
    await seed(client);

    storage = new MemoryStorage();
    search = new MemorySearch();

    app = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      queue: false,
      storage,
      search,
      ai: createStubAiClient(),
    });
    await app.ready();

    adminToken = await login('admin@quotely.local');
    memberToken = await login('member@quotely.local');
    reviewerToken = await login(await addReviewer('reviewer@quotely.local'));
    const [vector] = await app.ai.embed(['quarterly figures']);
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
    return (response.json() as { access_token: string }).access_token;
  }

  async function addReviewer(email: string): Promise<string> {
    const roleId = (
      await client.query<{ id: string }>(
        'SELECT id FROM workspace_role WHERE workspace_id = $1 AND role_key = $2',
        [SEED_IDS.workspace, 'reviewer_approver'],
      )
    ).rows[0]?.id as string;
    const userId = randomUUID();
    const memberId = randomUUID();
    await client.query(
      `INSERT INTO user_account (id, auth_subject, email, display_name, status, password_hash)
       VALUES ($1, $2, $3, $4, 'active', $5)`,
      [userId, `local:${userId}`, email, 'reviewer', PASSWORD_HASH],
    );
    await client.query(
      `INSERT INTO membership (workspace_id, id, user_id, status, joined_at)
       VALUES ($1, $2, $3, 'active', now())`,
      [SEED_IDS.workspace, memberId, userId],
    );
    await client.query(`INSERT INTO member_role (workspace_id, member_id, role_id) VALUES ($1, $2, $3)`, [
      SEED_IDS.workspace,
      memberId,
      roleId,
    ]);
    return email;
  }

  function headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  async function makeDocument(
    title: string,
    options: { date?: string; text?: string; visibility?: 'normal' | 'restricted' } = {},
  ): Promise<Fixture> {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const runId = randomUUID();
    const anchorId = randomUUID();
    const text = options.text ?? 'quarterly figures for the vendor';

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        SEED_IDS.workspace,
        documentId,
        SEED_IDS.documentType,
        title,
        options.visibility ?? 'normal',
        SEED_IDS.memberships.admin,
      ],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, document_date, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/x/sha256/q', 'doc.pdf', 'application/pdf',
               1024, decode('00ff', 'hex'), $4, $5)`,
      [SEED_IDS.workspace, versionId, documentId, options.date ?? '2026-11-02', SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO version_control (workspace_id, version_id, document_id, approval_state, published_at)
       VALUES ($1, $2, $3, 'approved', now())`,
      [SEED_IDS.workspace, versionId, documentId],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, published_at)
       VALUES ($1, $2, $3, $4, 1, 'organized', 'succeeded', now())`,
      [SEED_IDS.workspace, runId, versionId, SEED_IDS.typeProfile],
    );
    await client.query(
      `INSERT INTO source_anchor
         (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, passage,
          qdrant_point_id, text_byte_start, text_byte_length)
       VALUES ($1, $2, $3, $4, 1, 'page', 1, $5, $6, 0, $7)`,
      [SEED_IDS.workspace, anchorId, versionId, runId, text, randomUUID(), Buffer.byteLength(text)],
    );
    await app.searchService.replaceVersion(versionId, [
      {
        pointId: randomUUID(),
        anchorId,
        workspaceId: SEED_IDS.workspace,
        versionId,
        documentId,
        chunkNo: 1,
        vector: queryVector,
        locatorKind: 'page',
        pageNo: 1,
        sheetName: null,
      },
    ]);

    if (!collectionId) {
      const created = await app.inject({
        method: 'POST',
        url: '/collections',
        headers: headers(adminToken),
        payload: { collection_kind: 'case_file', name: 'Generation scope' },
      });
      collectionId = (created.json() as { id: string }).id;
    }
    await client.query(
      `INSERT INTO collection_document (workspace_id, collection_id, document_id, association_state)
       VALUES ($1, $2, $3, 'confirmed')`,
      [SEED_IDS.workspace, collectionId, documentId],
    );

    return { documentId, versionId, anchorId };
  }

  async function generate(token: string, payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/generation',
      headers: headers(token),
      payload,
    });
  }

  it('generates a report, a comparison and a timeline, each with cited claims', async () => {
    await makeDocument('Report source one', { text: 'quarterly figures for the vendor', date: '2026-11-01' });
    await makeDocument('Report source two', { text: 'quarterly figures for the buyer', date: '2026-11-05' });

    for (const [kind, template] of [
      ['report', 'report.standard'],
      ['comparison', 'comparison.side_by_side'],
      ['timeline', 'timeline.chronological'],
    ] as const) {
      const response = await generate(adminToken, {
        output_kind: kind,
        collection_ids: [collectionId],
      });
      expect(response.statusCode, `${kind}: ${response.body}`).toBe(201);
      const output = response.json() as Output;

      expect(output.output_kind).toBe(kind);
      expect(output.template_key).toBe(template);
      expect(output.lifecycle).toBe('generated');
      expect(output.claims.length).toBeGreaterThan(0);
      expect(output.inputs.length).toBeGreaterThan(0);

      for (const claim of output.claims) {
        expect(claim.citations.length > 0 || claim.support_state === 'insufficient').toBe(true);
      }
      const cited = output.claims.flatMap((claim) => claim.citations);
      expect(cited.length).toBeGreaterThan(0);
      for (const citation of cited) {
        const anchor = await client.query(
          'SELECT version_id FROM source_anchor WHERE workspace_id = $1 AND id = $2',
          [SEED_IDS.workspace, citation.anchor_id],
        );
        expect(anchor.rowCount).toBe(1);
      }
    }
  });

  it('refuses a comparison over one document, an empty scope and an unknown template', async () => {
    const single = await makeDocument('Lonely document', { text: 'quarterly figures alone' });

    const oneDocument = await generate(adminToken, {
      output_kind: 'comparison',
      document_ids: [single.documentId],
    });
    expect(oneDocument.statusCode).toBe(400);
    expect((oneDocument.json() as { code: string }).code).toBe('comparison_needs_two_documents');

    const empty = await generate(adminToken, {
      output_kind: 'report',
      document_ids: [randomUUID()],
    });
    expect(empty.statusCode).toBe(400);
    expect((empty.json() as { code: string }).code).toBe('no_evidence');

    const badTemplate = await generate(adminToken, {
      output_kind: 'report',
      template_key: 'report.imaginary',
      collection_ids: [collectionId],
    });
    expect(badTemplate.statusCode).toBe(400);
    expect((badTemplate.json() as { code: string }).code).toBe('unknown_template');

    const badKind = await generate(adminToken, { output_kind: 'summary', collection_ids: [collectionId] });
    expect(badKind.statusCode).toBe(400);
  });

  it('stores a timeline in date order even when the service answers out of order', async () => {
    const later = await makeDocument('Later document', { text: 'quarterly figures later', date: '2026-12-20' });
    const earlier = await makeDocument('Earlier document', { text: 'quarterly figures earlier', date: '2026-10-01' });

    const reversed: GeneratedClaim[] = [
      { body: 'Later first.', supportState: 'supported', citations: [later.anchorId] },
      { body: 'Earlier second.', supportState: 'supported', citations: [earlier.anchorId] },
    ];
    const base = createStubAiClient();
    const fakeAi: AiServiceClient = {
      ...base,
      async generate() {
        return { modelKey: 'reversed-generator', claims: reversed };
      },
    };

    const fakeApp = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      queue: false,
      storage,
      search,
      ai: fakeAi,
    });
    await fakeApp.ready();

    try {
      const token = (
        (await fakeApp.inject({
          method: 'POST',
          url: '/auth/login',
          payload: { email: 'admin@quotely.local', password: PASSWORD },
        })).json() as { access_token: string }
      ).access_token;

      const response = await fakeApp.inject({
        method: 'POST',
        url: '/generation',
        headers: headers(token),
        payload: {
          output_kind: 'timeline',
          document_ids: [later.documentId, earlier.documentId],
        },
      });
      expect(response.statusCode).toBe(201);
      const output = response.json() as Output;
      expect(output.claims.map((claim) => claim.body)).toEqual([
        'Earlier second.',
        'Later first.',
      ]);
      expect(output.claims.map((claim) => claim.ordinal)).toEqual([1, 2]);
    } finally {
      await fakeApp.close();
    }
  });

  it('freezes the inputs and refuses to open for a reader who lost access', async () => {
    const restricted = await makeDocument('Restricted source', {
      text: 'quarterly figures restricted',
      visibility: 'restricted',
    });
    const other = await makeDocument('Open source', { text: 'quarterly figures open' });
    const grantId = randomUUID();
    await client.query(
      `INSERT INTO document_grant (workspace_id, id, document_id, member_id)
       VALUES ($1, $2, $3, $4)`,
      [SEED_IDS.workspace, grantId, restricted.documentId, SEED_IDS.memberships.admin],
    );

    const response = await generate(adminToken, {
      output_kind: 'report',
      document_ids: [restricted.documentId, other.documentId],
    });
    expect(response.statusCode).toBe(201);
    const output = response.json() as Output;
    expect(output.inputs.map((input) => input.document_version_id)).toContain(restricted.versionId);

    await client.query('DELETE FROM document_grant WHERE workspace_id = $1 AND id = $2', [
      SEED_IDS.workspace,
      grantId,
    ]);

    const reopened = await app.inject({
      method: 'GET',
      url: `/outputs/${output.id}`,
      headers: headers(adminToken),
    });
    expect(reopened.statusCode).toBe(403);
    expect((reopened.json() as { code: string }).code).toBe('output_not_visible');

    const listed = await app.inject({
      method: 'GET',
      url: '/outputs',
      headers: headers(adminToken),
    });
    expect((listed.json() as { outputs: Output[] }).outputs.map((row) => row.id)).not.toContain(
      output.id,
    );
  });

  it('saves a generated report as a document version that appears in the list with its own history', async () => {
    const response = await generate(adminToken, {
      output_kind: 'report',
      collection_ids: [collectionId],
      title: 'Quarterly report',
    });
    expect(response.statusCode).toBe(201);
    const output = response.json() as Output;

    const saved = await app.inject({
      method: 'POST',
      url: `/outputs/${output.id}/save-as-document`,
      headers: headers(adminToken),
      payload: { type_id: SEED_IDS.documentType },
    });
    expect(saved.statusCode, saved.body).toBe(201);
    const body = saved.json() as { document_id: string; document_version_id: string; approval_state: string };
    expect(body.approval_state).toBe('draft');

    const reopened = await app.inject({
      method: 'GET',
      url: `/outputs/${output.id}`,
      headers: headers(adminToken),
    });
    expect((reopened.json() as Output).lifecycle).toBe('saved');
    expect((reopened.json() as Output).result_version_id).toBe(body.document_version_id);

    const list = await app.inject({
      method: 'GET',
      url: '/documents',
      headers: headers(adminToken),
    });
    expect(list.statusCode).toBe(200);
    const ids = (list.json() as { documents: { id: string }[] }).documents.map((doc) => doc.id);
    expect(ids).toContain(body.document_id);

    const history = await app.inject({
      method: 'GET',
      url: `/documents/${body.document_id}/history`,
      headers: headers(adminToken),
    });
    expect(history.statusCode).toBe(200);
    const events = (history.json() as { events: { event_key: string }[] }).events;
    expect(events.map((event) => event.event_key)).toContain('output.saved');
  });

  it('routes the saved report through normal approval: a member cannot publish it, a reviewer can', async () => {
    const response = await generate(adminToken, {
      output_kind: 'report',
      collection_ids: [collectionId],
      title: 'Report to approve',
    });
    const output = response.json() as Output;
    const saved = await app.inject({
      method: 'POST',
      url: `/outputs/${output.id}/save-as-document`,
      headers: headers(adminToken),
      payload: { type_id: SEED_IDS.documentType },
    });
    const versionId = (saved.json() as { document_version_id: string }).document_version_id;

    const asMember = await app.inject({
      method: 'PATCH',
      url: `/versions/${versionId}/publish`,
      headers: headers(memberToken),
      payload: {},
    });
    expect(asMember.statusCode).toBe(403);

    const approved = await app.inject({
      method: 'POST',
      url: `/versions/${versionId}/approve`,
      headers: headers(reviewerToken),
      payload: { note: 'report checked' },
    });
    expect(approved.statusCode).toBe(200);

    const published = await app.inject({
      method: 'PATCH',
      url: `/versions/${versionId}/publish`,
      headers: headers(reviewerToken),
      payload: {},
    });
    expect(published.statusCode).toBe(200);
    expect((published.json() as { published_at: string }).published_at).toBeTruthy();

    const asMemberAgain = await app.inject({
      method: 'PATCH',
      url: `/versions/${versionId}/retire`,
      headers: headers(memberToken),
      payload: { reason: 'nope' },
    });
    expect(asMemberAgain.statusCode).toBe(403);
  });
});
