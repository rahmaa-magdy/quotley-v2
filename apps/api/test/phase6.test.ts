/**
 * Phase 6: evidence retrieval and generation, against a real Postgres and the
 * real HTTP stack, with the AI service stubbed.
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
import { processVersion } from '../src/services/pipeline.js';
import { MemoryStorage } from './memory-storage.js';
import { MemorySearch } from './memory-search.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const ADMIN_EMAIL = 'admin@quotely.local';
const MEMBER_EMAIL = 'member@quotely.local';
const PASSWORD = 'Quotely-dev-2026!';
const QUESTION = 'invoice total amount';

interface Fixture {
  documentId: string;
  versionId: string;
  runId: string;
  anchorId: string;
  fileRef: string;
}

describeWithDatabase('Phase 6: evidence retrieval and generation', () => {
  let app: FastifyInstance;
  let client: Client;
  let storage: MemoryStorage;
  let search: MemorySearch;
  let adminToken: string;
  let memberToken: string;
  let queryVector: number[];

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 6);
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

    adminToken = (await login(ADMIN_EMAIL)).access_token;
    memberToken = (await login(MEMBER_EMAIL)).access_token;
    const [vector] = await app.ai.embed([QUESTION]);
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

  function headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  /** A published document with one passage, its bytes in storage and its vector indexed. */
  async function makeDocument(
    title: string,
    text: string,
    options: { visibility?: 'normal' | 'restricted'; pageNo?: number } = {},
  ): Promise<Fixture> {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const runId = randomUUID();
    const anchorId = randomUUID();
    const bytes = Buffer.from(`%PDF-1.4 ${title}`);
    const fileRef = `workspaces/${SEED_IDS.workspace}/sha256/${randomUUID()}`;
    await storage.put(fileRef, bytes, 'application/pdf');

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
       VALUES ($1, $2, $3, 1, 'upload', $4, 'doc.pdf', 'application/pdf', $5,
               decode('00ff', 'hex'), '2026-11-02', $6)`,
      [SEED_IDS.workspace, versionId, documentId, fileRef, bytes.byteLength, SEED_IDS.memberships.admin],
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
       VALUES ($1, $2, $3, $4, 1, 'page', $5, $6, $7, 0, $8)`,
      [
        SEED_IDS.workspace,
        anchorId,
        versionId,
        runId,
        options.pageNo ?? 1,
        text,
        randomUUID(),
        Buffer.byteLength(text, 'utf8'),
      ],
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
        pageNo: options.pageNo ?? 1,
        sheetName: null,
      },
    ]);

    return { documentId, versionId, runId, anchorId, fileRef };
  }

  async function ask(token: string, payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/retrieval/questions',
      headers: headers(token),
      payload,
    });
  }

  interface Claim {
    id: string;
    ordinal: number;
    body: string;
    support_state: string;
    citations: { citation_no: number; anchor_id: string; document_version_id: string }[];
  }

  interface Output {
    id: string;
    lifecycle: string;
    model_key: string | null;
    prompt: string;
    inputs: { document_version_id: string; processing_run_id: string }[];
    claims: Claim[];
    result_version_id: string | null;
  }

  it('stores an answer as ordered claims with citations and the inputs it read', async () => {
    await makeDocument('Quotation one', 'the invoice total amount is 1150 EGP');
    await makeDocument('Quotation two', 'second invoice total amount is 990 EGP');

    const response = await ask(adminToken, { question: QUESTION });
    expect(response.statusCode).toBe(201);
    const output = response.json() as Output;

    expect(output.lifecycle).toBe('generated');
    expect(output.model_key).toBe('stub-generator');
    expect(output.claims.length).toBeGreaterThan(0);
    expect(output.claims.map((claim) => claim.ordinal)).toEqual(
      output.claims.map((_, index) => index + 1),
    );
    for (const claim of output.claims) {
      expect(claim.citations.length > 0 || claim.support_state === 'insufficient').toBe(true);
      for (const citation of claim.citations) {
        expect(citation.anchor_id).toBeTruthy();
        expect(citation.document_version_id).toBeTruthy();
      }
    }

    // Every citation points at a real anchor, and every input at a real run.
    const cited = output.claims.flatMap((claim) => claim.citations);
    for (const citation of cited) {
      const anchor = await client.query(
        'SELECT version_id FROM source_anchor WHERE workspace_id = $1 AND id = $2',
        [SEED_IDS.workspace, citation.anchor_id],
      );
      expect(anchor.rowCount).toBe(1);
      expect(anchor.rows[0]?.version_id).toBe(citation.document_version_id);
    }
    expect(output.inputs.length).toBeGreaterThan(0);
    for (const input of output.inputs) {
      const run = await client.query(
        'SELECT version_id FROM processing_run WHERE workspace_id = $1 AND id = $2',
        [SEED_IDS.workspace, input.processing_run_id],
      );
      expect(run.rowCount).toBe(1);
      expect(run.rows[0]?.version_id).toBe(input.document_version_id);
    }

    const fetched = await app.inject({
      method: 'GET',
      url: `/outputs/${output.id}`,
      headers: headers(adminToken),
    });
    expect(fetched.statusCode).toBe(200);
    expect((fetched.json() as Output).lifecycle).toBe('generated');
  });

  it('never presents a claim without a real citation as fact', async () => {
    await makeDocument('Quotation three', 'invoice total amount for the fake service');

    const fakeClaims: GeneratedClaim[] = [
      { body: 'A claim with no citation at all.', supportState: 'supported', citations: [] },
      {
        body: 'A claim citing an anchor the answer never read.',
        supportState: 'supported',
        citations: [randomUUID()],
      },
      { body: 'A claim with an unknown support state.', supportState: 'certain' as never, citations: [] },
    ];
    const base = createStubAiClient();
    const fakeAi: AiServiceClient = {
      ...base,
      async generate() {
        return { modelKey: 'fake-generator', claims: fakeClaims };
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
          payload: { email: ADMIN_EMAIL, password: PASSWORD },
        })).json() as { access_token: string }
      ).access_token;

      const response = await fakeApp.inject({
        method: 'POST',
        url: '/retrieval/questions',
        headers: headers(token),
        payload: { question: QUESTION },
      });
      expect(response.statusCode).toBe(201);
      const output = response.json() as Output;

      expect(output.claims).toHaveLength(3);
      for (const claim of output.claims) {
        expect(claim.support_state).toBe('insufficient');
        expect(claim.citations).toEqual([]);
      }
    } finally {
      await fakeApp.close();
    }
  });

  it('re-checks permissions every time a saved answer is opened', async () => {
    const restricted = await makeDocument(
      'Restricted quotation',
      'restricted invoice total amount is 500',
      { visibility: 'restricted' },
    );
    const grantId = randomUUID();
    await client.query(
      `INSERT INTO document_grant (workspace_id, id, document_id, member_id)
       VALUES ($1, $2, $3, $4)`,
      [SEED_IDS.workspace, grantId, restricted.documentId, SEED_IDS.memberships.admin],
    );

    const asked = await ask(adminToken, { question: QUESTION });
    expect(asked.statusCode).toBe(201);
    const output = asked.json() as Output;
    expect(output.inputs.map((input) => input.document_version_id)).toContain(restricted.versionId);

    const opened = await app.inject({
      method: 'GET',
      url: `/outputs/${output.id}`,
      headers: headers(adminToken),
    });
    expect(opened.statusCode).toBe(200);

    await client.query('DELETE FROM document_grant WHERE workspace_id = $1 AND id = $2', [
      SEED_IDS.workspace,
      grantId,
    ]);

    const afterRevoke = await app.inject({
      method: 'GET',
      url: `/outputs/${output.id}`,
      headers: headers(adminToken),
    });
    expect(afterRevoke.statusCode).toBe(403);
    expect((afterRevoke.json() as { code: string }).code).toBe('output_not_visible');

    const listed = await app.inject({
      method: 'GET',
      url: '/outputs',
      headers: headers(adminToken),
    });
    expect(listed.statusCode).toBe(200);
    const listedIds = (listed.json() as { outputs: Output[] }).outputs.map((row) => row.id);
    expect(listedIds).not.toContain(output.id);
  });

  it('keeps a cited passage when the document is read again', async () => {
    const quoted = await makeDocument('Re-read quotation', 'invoice total amount quoted twice');

    const asked = await ask(adminToken, { question: QUESTION, document_ids: [quoted.documentId] });
    expect(asked.statusCode).toBe(201);
    const output = asked.json() as Output;
    const cited = output.claims.flatMap((claim) => claim.citations);
    expect(cited.length).toBeGreaterThan(0);
    expect(cited.map((citation) => citation.anchor_id)).toContain(quoted.anchorId);

    // A second read of the same version replaces its output, except the rows the
    // stored answer cites: those are evidence and stay where they are.
    await processVersion(
      {
        db: app.db,
        ai: app.ai,
        search: app.searchService,
        storage: app.storage,
        embeddingModel: 'stub',
      },
      { workspaceId: SEED_IDS.workspace, documentId: quoted.documentId, versionId: quoted.versionId },
    );

    const anchor = await client.query(
      'SELECT id FROM source_anchor WHERE workspace_id = $1 AND id = $2',
      [SEED_IDS.workspace, quoted.anchorId],
    );
    expect(anchor.rowCount).toBe(1);

    const reopened = await app.inject({
      method: 'GET',
      url: `/outputs/${output.id}`,
      headers: headers(adminToken),
    });
    expect(reopened.statusCode).toBe(200);
    const body = reopened.json() as Output;
    expect(body.inputs).toEqual(output.inputs);
    expect(body.claims.flatMap((claim) => claim.citations).map((c) => c.anchor_id)).toContain(
      quoted.anchorId,
    );
  });

  it('saves the answer as a new document version that starts in draft', async () => {
    const asked = await ask(adminToken, { question: QUESTION });
    const output = asked.json() as Output;

    const saved = await app.inject({
      method: 'POST',
      url: `/outputs/${output.id}/save`,
      headers: headers(adminToken),
      payload: { type_id: SEED_IDS.documentType, title: 'Saved answer' },
    });
    expect(saved.statusCode).toBe(201);
    const body = saved.json() as {
      document_id: string;
      document_version_id: string;
      revision_no: number;
      approval_state: string;
    };
    expect(body.approval_state).toBe('draft');
    expect(body.revision_no).toBe(1);

    const version = await client.query<{ origin: string; file_ref: string; media_type: string }>(
      `SELECT origin, file_ref, media_type FROM document_version
        WHERE workspace_id = $1 AND id = $2`,
      [SEED_IDS.workspace, body.document_version_id],
    );
    expect(version.rows[0]?.origin).toBe('generated');
    expect(version.rows[0]?.media_type).toBe('text/markdown');
    expect(await storage.exists(version.rows[0]?.file_ref as string)).toBe(true);
    const rendered = (await storage.get(version.rows[0]?.file_ref as string)).toString('utf8');
    expect(rendered).toContain('## Claim 1');
    expect(rendered).toContain('insufficient');

    const control = await client.query<{ approval_state: string; published_at: Date | null }>(
      `SELECT approval_state, published_at FROM version_control
        WHERE workspace_id = $1 AND version_id = $2`,
      [SEED_IDS.workspace, body.document_version_id],
    );
    expect(control.rows[0]?.approval_state).toBe('draft');
    expect(control.rows[0]?.published_at).toBeNull();

    const reopened = await app.inject({
      method: 'GET',
      url: `/outputs/${output.id}`,
      headers: headers(adminToken),
    });
    expect((reopened.json() as Output).result_version_id).toBe(body.document_version_id);
    expect((reopened.json() as Output).lifecycle).toBe('saved');

    const again = await app.inject({
      method: 'POST',
      url: `/outputs/${output.id}/save`,
      headers: headers(adminToken),
      payload: { type_id: SEED_IDS.documentType },
    });
    expect(again.statusCode).toBe(409);
    expect((again.json() as { code: string }).code).toBe('output_already_saved');

    const withoutType = await ask(adminToken, { question: QUESTION });
    const noType = await app.inject({
      method: 'POST',
      url: `/outputs/${(withoutType.json() as Output).id}/save`,
      headers: headers(adminToken),
      payload: {},
    });
    expect(noType.statusCode).toBe(400);
    expect((noType.json() as { code: string }).code).toBe('type_required');
  });

  it('filters the list and refuses a caller without output.generate', async () => {
    const asked = await ask(adminToken, { question: QUESTION, output_kind: 'report' });
    expect(asked.statusCode).toBe(201);
    const output = asked.json() as Output;

    const byKind = await app.inject({
      method: 'GET',
      url: '/outputs?output_kind=report',
      headers: headers(adminToken),
    });
    const kinds = (byKind.json() as { outputs: Output[] }).outputs;
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds.every((row) => row.id === output.id || row.prompt === QUESTION)).toBe(true);

    const byRequester = await app.inject({
      method: 'GET',
      url: `/outputs?requested_by=${SEED_IDS.memberships.admin}&limit=2`,
      headers: headers(adminToken),
    });
    expect(byRequester.statusCode).toBe(200);
    expect((byRequester.json() as { outputs: Output[] }).outputs.length).toBeLessThanOrEqual(2);

    // The workspace member holds document.view and search.run, not output.generate.
    const denied = await ask(memberToken, { question: QUESTION });
    expect(denied.statusCode).toBe(403);

    const deniedList = await app.inject({
      method: 'GET',
      url: '/outputs',
      headers: headers(memberToken),
    });
    expect(deniedList.statusCode).toBe(403);
  });
});
