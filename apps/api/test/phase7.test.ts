/**
 * Phase 7: version governance and audit history, against a real Postgres and
 * the real HTTP stack.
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

const PASSWORD = 'Quotely-dev-2026!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$CleX8A2UT1xyW/dOOJ0bSQ$nxDEblDVzgVea9Fn9hH2lnu1Vy9MAse8m7mnOiSId6I';

interface VersionFixture {
  documentId: string;
  versionId: string;
}

describeWithDatabase('Phase 7: version governance and audit history', () => {
  let app: FastifyInstance;
  let client: Client;
  let storage: MemoryStorage;
  let search: MemorySearch;
  const tokens: Record<string, string> = {};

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

    tokens.admin = await login('admin@quotely.local');
    tokens.member = await login('member@quotely.local');
    tokens.reviewer = await login(await addMember('reviewer@quotely.local', 'reviewer_approver'));
    tokens.auditor = await login(await addMember('auditor@quotely.local', 'auditor'));
    tokens.plain = await login(await addMember('user@quotely.local', 'user'));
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

  /** A member holding exactly one of the seeded roles. */
  async function addMember(email: string, roleKey: string): Promise<string> {
    const roleId = (
      await client.query<{ id: string }>(
        'SELECT id FROM workspace_role WHERE workspace_id = $1 AND role_key = $2',
        [SEED_IDS.workspace, roleKey],
      )
    ).rows[0]?.id as string;

    const userId = randomUUID();
    const memberId = randomUUID();
    await client.query(
      `INSERT INTO user_account (id, auth_subject, email, display_name, status, password_hash)
       VALUES ($1, $2, $3, $4, 'active', $5)`,
      [userId, `local:${userId}`, email, email.split('@')[0], PASSWORD_HASH],
    );
    await client.query(
      `INSERT INTO membership (workspace_id, id, user_id, status, joined_at)
       VALUES ($1, $2, $3, 'active', now())`,
      [SEED_IDS.workspace, memberId, userId],
    );
    await client.query(
      `INSERT INTO member_role (workspace_id, member_id, role_id) VALUES ($1, $2, $3)`,
      [SEED_IDS.workspace, memberId, roleId],
    );
    return email;
  }

  function headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': SEED_IDS.workspace };
  }

  async function makeVersion(title: string, withAnchor = false): Promise<VersionFixture> {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const runId = randomUUID();

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, $4, 'normal', $5)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, title, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, document_date, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/x/sha256/g', 'doc.pdf', 'application/pdf',
               1024, decode('00ff', 'hex'), '2026-11-02', $4)`,
      [SEED_IDS.workspace, versionId, documentId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO version_control (workspace_id, version_id, document_id, approval_state)
       VALUES ($1, $2, $3, 'draft')`,
      [SEED_IDS.workspace, versionId, documentId],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, published_at)
       VALUES ($1, $2, $3, $4, 1, 'organized', 'succeeded', now())`,
      [SEED_IDS.workspace, runId, versionId, SEED_IDS.typeProfile],
    );

    if (withAnchor) {
      const anchorId = randomUUID();
      await client.query(
        `INSERT INTO source_anchor
           (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, passage,
            qdrant_point_id, text_byte_start, text_byte_length)
         VALUES ($1, $2, $3, $4, 1, 'page', 1, 'invoice total amount 4242', $5, 0, 26)`,
        [SEED_IDS.workspace, anchorId, versionId, runId, randomUUID()],
      );
      const [vector] = await app.ai.embed(['invoice total amount']);
      await app.searchService.replaceVersion(versionId, [
        {
          pointId: randomUUID(),
          anchorId,
          workspaceId: SEED_IDS.workspace,
          versionId,
          documentId,
          chunkNo: 1,
          vector: vector as number[],
          locatorKind: 'page',
          pageNo: 1,
          sheetName: null,
        },
      ]);
    }

    return { documentId, versionId };
  }

  async function lifecycle(versionId: string) {
    return client.query<{
      approval_state: string;
      decided_by: string | null;
      published_by: string | null;
      published_at: Date | null;
      effective_from: Date | null;
      retired_at: Date | null;
    }>(
      `SELECT approval_state, decided_by, published_by, published_at, effective_from, retired_at
         FROM version_control WHERE workspace_id = $1 AND version_id = $2`,
      [SEED_IDS.workspace, versionId],
    );
  }

  it('moves a version from draft to approved to published, with who and when', async () => {
    const fixture = await makeVersion('Governed document');

    const submitted = await app.inject({
      method: 'POST',
      url: `/versions/${fixture.versionId}/submit`,
      headers: headers(tokens.reviewer as string),
      payload: { note: 'please review' },
    });
    expect(submitted.statusCode).toBe(200);

    const approved = await app.inject({
      method: 'POST',
      url: `/versions/${fixture.versionId}/approve`,
      headers: headers(tokens.reviewer as string),
      payload: { note: 'checked against the original' },
    });
    expect(approved.statusCode).toBe(200);
    expect((approved.json() as { approval_state: string }).approval_state).toBe('approved');

    const effectiveFrom = '2027-01-01T00:00:00.000Z';
    const published = await app.inject({
      method: 'PATCH',
      url: `/versions/${fixture.versionId}/publish`,
      headers: headers(tokens.reviewer as string),
      payload: { effective_from: effectiveFrom },
    });
    expect(published.statusCode).toBe(200);
    const body = published.json() as { published_at: string; published_by: string; effective_from: string };
    expect(body.published_by).toBeTruthy();
    expect(body.published_at).toBeTruthy();
    expect(new Date(body.effective_from).toISOString()).toBe(effectiveFrom);

    const row = await lifecycle(fixture.versionId);
    expect(row.rows[0]?.approval_state).toBe('approved');
    expect(row.rows[0]?.decided_by).toBeTruthy();
    expect(row.rows[0]?.published_by).toBeTruthy();
    expect(row.rows[0]?.published_at).toBeInstanceOf(Date);

    // Every step left its event.
    const events = await client.query<{ event_key: string }>(
      `SELECT event_key FROM audit_event
        WHERE workspace_id = $1 AND version_id = $2 ORDER BY occurred_at`,
      [SEED_IDS.workspace, fixture.versionId],
    );
    expect(events.rows.map((row) => row.event_key)).toEqual([
      'version.submitted',
      'version.approved',
      'version.published',
    ]);
  });

  it('refuses to publish a rejected version and refuses a retirement without a published version', async () => {
    const fixture = await makeVersion('Rejected document');

    const rejected = await app.inject({
      method: 'POST',
      url: `/versions/${fixture.versionId}/reject`,
      headers: headers(tokens.reviewer as string),
      payload: { note: 'wrong scan' },
    });
    expect(rejected.statusCode).toBe(200);
    expect((rejected.json() as { approval_state: string }).approval_state).toBe('rejected');

    const published = await app.inject({
      method: 'PATCH',
      url: `/versions/${fixture.versionId}/publish`,
      headers: headers(tokens.reviewer as string),
      payload: {},
    });
    expect(published.statusCode).toBe(409);
    expect((published.json() as { code: string }).code).toBe('version_not_approved');

    const retired = await app.inject({
      method: 'PATCH',
      url: `/versions/${fixture.versionId}/retire`,
      headers: headers(tokens.reviewer as string),
      payload: { reason: 'no longer needed' },
    });
    expect(retired.statusCode).toBe(409);
    expect((retired.json() as { code: string }).code).toBe('version_not_published');

    const noReason = await app.inject({
      method: 'PATCH',
      url: `/versions/${fixture.versionId}/retire`,
      headers: headers(tokens.reviewer as string),
      payload: {},
    });
    expect(noReason.statusCode).toBe(400);
  });

  it('publishes a new revision and retires the old one in the same step', async () => {
    const first = await makeVersion('Two revisions');
    await app.inject({
      method: 'POST',
      url: `/versions/${first.versionId}/approve`,
      headers: headers(tokens.admin as string),
      payload: {},
    });
    const publishedFirst = await app.inject({
      method: 'PATCH',
      url: `/versions/${first.versionId}/publish`,
      headers: headers(tokens.admin as string),
      payload: {},
    });
    expect(publishedFirst.statusCode).toBe(200);

    const secondVersionId = randomUUID();
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, document_date, created_by)
       VALUES ($1, $2, $3, 2, 'upload', 'workspaces/x/sha256/h', 'doc2.pdf', 'application/pdf',
               1024, decode('00fe', 'hex'), '2026-11-03', $4)`,
      [SEED_IDS.workspace, secondVersionId, first.documentId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO version_control (workspace_id, version_id, document_id, approval_state)
       VALUES ($1, $2, $3, 'draft')`,
      [SEED_IDS.workspace, secondVersionId, first.documentId],
    );
    await app.inject({
      method: 'POST',
      url: `/versions/${secondVersionId}/approve`,
      headers: headers(tokens.admin as string),
      payload: {},
    });
    const publishedSecond = await app.inject({
      method: 'PATCH',
      url: `/versions/${secondVersionId}/publish`,
      headers: headers(tokens.admin as string),
      payload: {},
    });
    expect(publishedSecond.statusCode).toBe(200);

    const old = await lifecycle(first.versionId);
    expect(old.rows[0]?.retired_at).toBeInstanceOf(Date);

    const retired = await client.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM audit_event
        WHERE workspace_id = $1 AND version_id = $2 AND event_key = 'version.retired'`,
      [SEED_IDS.workspace, first.versionId],
    );
    expect(retired.rows[0]?.details.reason).toBe('superseded');
    expect(retired.rows[0]?.details.superseded_by).toBe(secondVersionId);
  });

  it('refuses a Workspace Member and records the refusal', async () => {
    const fixture = await makeVersion('Member tries to publish');

    const denied = await app.inject({
      method: 'POST',
      url: `/versions/${fixture.versionId}/approve`,
      headers: headers(tokens.member as string),
      payload: {},
    });
    expect(denied.statusCode).toBe(403);

    const refusal = await client.query<{ event_key: string; actor_member_id: string }>(
      `SELECT event_key, actor_member_id FROM audit_event
        WHERE workspace_id = $1 AND event_key = 'version.publish_refused'
        ORDER BY occurred_at DESC LIMIT 1`,
      [SEED_IDS.workspace],
    );
    expect(refusal.rows[0]?.event_key).toBe('version.publish_refused');
    expect(refusal.rows[0]?.actor_member_id).toBe(SEED_IDS.memberships.member);

    // The Reviewer / Approver role can, so the refusal is about the role, not the endpoint.
    const allowed = await app.inject({
      method: 'POST',
      url: `/versions/${fixture.versionId}/approve`,
      headers: headers(tokens.reviewer as string),
      payload: {},
    });
    expect(allowed.statusCode).toBe(200);
  });

  it('refuses UPDATE and DELETE on audit_event in the database itself', async () => {
    await expect(
      client.query(`UPDATE audit_event SET event_key = 'tampered' WHERE workspace_id = $1`, [
        SEED_IDS.workspace,
      ]),
    ).rejects.toThrow(/append only/);

    await expect(
      client.query(`DELETE FROM audit_event WHERE workspace_id = $1`, [SEED_IDS.workspace]),
    ).rejects.toThrow(/append only/);
  });

  it('serves the history behind history.view, filtered and paginated, inside the workspace', async () => {
    const otherWorkspace = randomUUID();
    await client.query(`INSERT INTO workspace (id, name, timezone) VALUES ($1, $2, $3)`, [
      otherWorkspace,
      'Other tenant',
      'UTC',
    ]);
    await client.query(
      `INSERT INTO audit_event (workspace_id, id, actor_kind, event_key, target_type, target_key)
       VALUES ($1, $2, 'system', 'tenant.other_event', 'workspace', '{}'::jsonb)`,
      [otherWorkspace, randomUUID()],
    );

    const page = await app.inject({
      method: 'GET',
      url: '/audit-events?limit=2&offset=0',
      headers: headers(tokens.auditor as string),
    });
    expect(page.statusCode).toBe(200);
    const body = page.json() as { events: { event_key: string }[]; limit: number };
    expect(body.events).toHaveLength(2);
    expect(body.events.map((event) => event.event_key)).not.toContain('tenant.other_event');

    const second = await app.inject({
      method: 'GET',
      url: '/audit-events?limit=2&offset=2',
      headers: headers(tokens.auditor as string),
    });
    const firstIds = body.events.map((event) => (event as unknown as { id: string }).id);
    const secondIds = (second.json() as { events: { id: string }[] }).events.map((event) => event.id);
    expect(secondIds.filter((id) => firstIds.includes(id))).toEqual([]);

    const byKey = await app.inject({
      method: 'GET',
      url: '/audit-events?event_key=version.published&limit=50',
      headers: headers(tokens.auditor as string),
    });
    const keys = (byKey.json() as { events: { event_key: string }[] }).events;
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((event) => event.event_key === 'version.published')).toBe(true);

    const byActor = await app.inject({
      method: 'GET',
      url: `/audit-events?actor_member_id=${SEED_IDS.memberships.member}&limit=50`,
      headers: headers(tokens.auditor as string),
    });
    const actorEvents = (byActor.json() as { events: { actor_member_id: string }[] }).events;
    expect(actorEvents.length).toBeGreaterThan(0);
    expect(actorEvents.every((event) => event.actor_member_id === SEED_IDS.memberships.member)).toBe(
      true,
    );

    const denied = await app.inject({
      method: 'GET',
      url: '/audit-events',
      headers: headers(tokens.plain as string),
    });
    expect(denied.statusCode).toBe(403);
  });

  it('serves one document history and exports the same rows as CSV', async () => {
    const fixture = await makeVersion('History document');
    await app.inject({
      method: 'POST',
      url: `/versions/${fixture.versionId}/submit`,
      headers: headers(tokens.admin as string),
      payload: {},
    });

    const history = await app.inject({
      method: 'GET',
      url: `/documents/${fixture.documentId}/history`,
      headers: headers(tokens.auditor as string),
    });
    expect(history.statusCode).toBe(200);
    const events = (history.json() as { events: { event_key: string; document_id: string }[] }).events;
    expect(events.map((event) => event.event_key)).toContain('version.submitted');
    expect(events.every((event) => event.document_id === fixture.documentId)).toBe(true);

    const exported = await app.inject({
      method: 'GET',
      url: `/audit-events/export?document_id=${fixture.documentId}`,
      headers: headers(tokens.auditor as string),
    });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-type']).toContain('text/csv');
    const csv = exported.body.split('\n');
    expect(csv[0]).toContain('event_key');
    expect(csv.some((line) => line.includes('version.submitted'))).toBe(true);

    const exportDenied = await app.inject({
      method: 'GET',
      url: '/audit-events/export',
      headers: headers(tokens.plain as string),
    });
    expect(exportDenied.statusCode).toBe(403);
  });

  it('refuses to move a collection under its own descendant', async () => {
    const parent = await app.inject({
      method: 'POST',
      url: '/collections',
      headers: headers(tokens.admin as string),
      payload: { collection_kind: 'case_file', name: 'Parent case' },
    });
    expect(parent.statusCode).toBe(201);
    const parentId = (parent.json() as { id: string }).id;

    const child = await app.inject({
      method: 'POST',
      url: '/collections',
      headers: headers(tokens.admin as string),
      payload: { collection_kind: 'case_file', name: 'Child case', parent_id: parentId },
    });
    expect(child.statusCode).toBe(201);
    const childId = (child.json() as { id: string }).id;

    const cycle = await app.inject({
      method: 'PATCH',
      url: `/collections/${parentId}`,
      headers: headers(tokens.admin as string),
      payload: { parent_id: childId },
    });
    expect(cycle.statusCode).toBe(400);
    expect((cycle.json() as { code: string }).code).toBe('collection_cycle');

    const self = await app.inject({
      method: 'PATCH',
      url: `/collections/${parentId}`,
      headers: headers(tokens.admin as string),
      payload: { parent_id: parentId },
    });
    expect(self.statusCode).toBe(400);

    const detach = await app.inject({
      method: 'PATCH',
      url: `/collections/${childId}`,
      headers: headers(tokens.admin as string),
      payload: { parent_id: null },
    });
    expect(detach.statusCode).toBe(200);
    expect((detach.json() as { parent_id: string | null }).parent_id).toBeNull();

    const moved = await client.query<{ event_key: string }>(
      `SELECT event_key FROM audit_event
        WHERE workspace_id = $1 AND event_key = 'collection.moved'`,
      [SEED_IDS.workspace],
    );
    expect(moved.rowCount).toBeGreaterThan(0);
  });

  it('makes a published version findable by search', async () => {
    const fixture = await makeVersion('Searchable after publish', true);

    const before = await app.inject({
      method: 'POST',
      url: '/search',
      headers: headers(tokens.admin as string),
      payload: { query: 'invoice total amount' },
    });
    expect(
      (before.json() as { results: { document_id: string }[] }).results.map((hit) => hit.document_id),
    ).not.toContain(fixture.documentId);

    await app.inject({
      method: 'POST',
      url: `/versions/${fixture.versionId}/approve`,
      headers: headers(tokens.admin as string),
      payload: {},
    });
    await app.inject({
      method: 'PATCH',
      url: `/versions/${fixture.versionId}/publish`,
      headers: headers(tokens.admin as string),
      payload: {},
    });

    const after = await app.inject({
      method: 'POST',
      url: '/search',
      headers: headers(tokens.admin as string),
      payload: { query: 'invoice total amount' },
    });
    const hits = (after.json() as { results: { document_id: string; document_version_id: string }[] }).results;
    expect(hits.map((hit) => hit.document_id)).toContain(fixture.documentId);
    expect(hits.find((hit) => hit.document_id === fixture.documentId)?.document_version_id).toBe(
      fixture.versionId,
    );
  });
});
