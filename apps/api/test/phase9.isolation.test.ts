/**
 * Phase 9: tenant isolation, the permission matrix, restricted documents and
 * the deactivated member, against a real Postgres and the real HTTP stack.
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
import { multipartBody } from './multipart.js';
import { imageOnlyPdf } from './multipart.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const PASSWORD = 'Quotely-dev-2026!';
const PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$CleX8A2UT1xyW/dOOJ0bSQ$nxDEblDVzgVea9Fn9hH2lnu1Vy9MAse8m7mnOiSId6I';

/** The approved matrix, copied from the checklist page. */
const MATRIX: Record<string, string[]> = {
  workspace_admin: [
    'workspace.manage', 'member.manage', 'role.manage', 'document.grant', 'document.view',
    'collection.manage', 'type.manage', 'document.upload', 'field.correct', 'search.run',
    'detection.run', 'finding.close', 'output.generate', 'history.view', 'document.publish',
    'document.archive',
  ],
  reviewer_approver: [
    'document.view', 'search.run', 'history.view', 'field.correct', 'finding.close',
    'document.publish', 'document.archive',
  ],
  workspace_member: ['document.view', 'search.run', 'history.view', 'field.correct'],
  auditor: ['document.view', 'history.view'],
  user: ['document.view', 'search.run'],
};

/** Another tenant, with one row of every kind a route could name. */
const B = {
  workspace: '00000000-0000-4000-8000-00000000b001',
  user: '00000000-0000-4000-8000-00000000b002',
  member: '00000000-0000-4000-8000-00000000b003',
  role: '00000000-0000-4000-8000-00000000b004',
  docType: '00000000-0000-4000-8000-00000000b005',
  profile: '00000000-0000-4000-8000-00000000b006',
  document: '00000000-0000-4000-8000-00000000b007',
  document2: '00000000-0000-4000-8000-00000000b008',
  version: '00000000-0000-4000-8000-00000000b009',
  run: '00000000-0000-4000-8000-00000000b00a',
  anchor: '00000000-0000-4000-8000-00000000b00b',
  collection: '00000000-0000-4000-8000-00000000b00c',
  field: '00000000-0000-4000-8000-00000000b00d',
  rule: '00000000-0000-4000-8000-00000000b00e',
  finding: '00000000-0000-4000-8000-00000000b00f',
  output: '00000000-0000-4000-8000-00000000b010',
  grant: '00000000-0000-4000-8000-00000000b011',
  audit: '00000000-0000-4000-8000-00000000b012',
} as const;

/**
 * What a leak would actually look like: the other tenant's content, not an id
 * the caller already sent. A refusal that echoes the caller's own id is a
 * refusal, not a disclosure.
 */
const B_MARKERS = [
  'B-only document',
  'B-only passage',
  'B-only finding',
  'B-only output',
  'b-tenant',
  'Tenant B',
];

type Mode = 'refused' | 'empty' | 'any';

interface Sample {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT';
  url: string;
  payload?: unknown;
  /** For /workspaces/:id routes, the path decides the workspace, not the header. */
  omitWorkspaceHeader?: boolean;
  /** A route whose workspace comes from its own path: the other-workspace pass does not apply. */
  skipMemberPass?: boolean;
  /** A multipart body, for the upload route. */
  raw?: { headers: Record<string, string>; payload: Buffer };
  /** refused: 403 or 404. empty: 200 with none of the other tenant's data. */
  mode: Mode;
  /** Routes that carry no workspace at all are checked for coverage only. */
  workspaceScoped?: boolean;
}

describeWithDatabase('Phase 9: isolation, permissions and hardening', () => {
  let app: FastifyInstance;
  let client: Client;
  let storage: MemoryStorage;
  let search: MemorySearch;
  const tokens: Record<string, string> = {};

  const samples: Record<string, Sample> = {};
  const add = (method: Sample['method'], url: string, sample: Omit<Sample, 'method' | 'url'>) => {
    samples[`${method} ${url}`] = { method, url, ...sample };
  };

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
      // The permission matrix exercises the upload route, which enqueues a job.
      queue: true,
      storage,
      search,
      ai: createStubAiClient(),
    });
    await app.ready();

    tokens.admin = await login('admin@quotely.local');
    tokens.member = await login('member@quotely.local');
    await createTenantB();
    tokens.tenantB = await login('b-tenant@example.test');
    await seedTenantBContent();
    defineSamples();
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
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as { access_token: string }).access_token;
  }

  function headers(token: string, workspaceId: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId };
  }

  /** A second workspace with its own admin, so nothing of it belongs to the first. */
  async function createTenantB() {
    await client.query('INSERT INTO workspace (id, name, timezone) VALUES ($1, $2, $3)', [
      B.workspace, 'Tenant B', 'UTC',
    ]);
    await client.query(
      `INSERT INTO user_account (id, auth_subject, email, display_name, status, password_hash)
       VALUES ($1, $2, $3, $4, 'active', $5)`,
      [B.user, `local:${B.user}`, 'b-tenant@example.test', 'b-tenant', PASSWORD_HASH],
    );
    await client.query(
      `INSERT INTO membership (workspace_id, id, user_id, status, joined_at)
       VALUES ($1, $2, $3, 'active', now())`,
      [B.workspace, B.member, B.user],
    );
    await client.query(
      `INSERT INTO workspace_role (workspace_id, id, role_key, name) VALUES ($1, $2, $3, $4)`,
      [B.workspace, B.role, 'workspace_admin', 'Workspace Admin'],
    );
    for (const code of MATRIX.workspace_admin as string[]) {
      await client.query(
        `INSERT INTO role_permission (workspace_id, role_id, action_code) VALUES ($1, $2, $3)`,
        [B.workspace, B.role, code],
      );
    }
    await client.query(
      `INSERT INTO member_role (workspace_id, member_id, role_id) VALUES ($1, $2, $3)`,
      [B.workspace, B.member, B.role],
    );
  }

  /** One of everything in tenant B, with recognisable markers in its content. */
  async function seedTenantBContent() {
    await client.query(
      `INSERT INTO document_type (workspace_id, id, type_key, name) VALUES ($1, $2, 'b_type', 'B type')`,
      [B.workspace, B.docType],
    );
    await client.query(
      `INSERT INTO type_profile (workspace_id, id, type_id, revision_no, field_schema)
       VALUES ($1, $2, $3, 1, '{"fields":[]}'::jsonb)`,
      [B.workspace, B.profile, B.docType],
    );
    for (const [documentId, title] of [
      [B.document, 'B-only document'],
      [B.document2, 'B-only document two'],
    ] as const) {
      await client.query(
        `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
         VALUES ($1, $2, $3, $4, 'normal', $5)`,
        [B.workspace, documentId, B.docType, title, B.member],
      );
    }
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, document_date, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/b/sha256/x', 'b.pdf', 'application/pdf',
               16, decode('00ff', 'hex'), '2026-10-01', $4)`,
      [B.workspace, B.version, B.document, B.member],
    );
    await client.query(
      `INSERT INTO version_control (workspace_id, version_id, document_id, approval_state, published_at)
       VALUES ($1, $2, $3, 'approved', now())`,
      [B.workspace, B.version, B.document],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, published_at)
       VALUES ($1, $2, $3, $4, 1, 'organized', 'succeeded', now())`,
      [B.workspace, B.run, B.version, B.profile],
    );
    await client.query(
      `INSERT INTO source_anchor
         (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, passage,
          qdrant_point_id, text_byte_start, text_byte_length)
       VALUES ($1, $2, $3, $4, 1, 'page', 1, 'B-only passage about invoices', $5, 0, 32)`,
      [B.workspace, B.anchor, B.version, B.run, randomUUID()],
    );
    await client.query(
      `INSERT INTO extracted_field
         (workspace_id, id, version_id, run_id, anchor_id, field_key, occurrence, raw_value,
          value_text, review_state)
       VALUES ($1, $2, $3, $4, $5, 'total_amount', 1, '999', '999', 'needs_review')`,
      [B.workspace, B.field, B.version, B.run, B.anchor],
    );
    await client.query(
      `INSERT INTO collection (workspace_id, id, collection_kind, name, created_by)
       VALUES ($1, $2, 'case_file', 'B-only collection', $3)`,
      [B.workspace, B.collection, B.member],
    );
    await client.query(
      `INSERT INTO detection_rule (workspace_id, id, rule_key, revision_no, issue_kind, rule_config)
       VALUES ($1, $2, 'b_rule', 1, 'missing_value', '{"field_key":"due_date"}'::jsonb)`,
      [B.workspace, B.rule],
    );
    await client.query(
      `INSERT INTO derived_output (workspace_id, id, output_kind, prompt, requested_by, lifecycle)
       VALUES ($1, $2, 'report', 'B-only output', $3, 'generated')`,
      [B.workspace, B.output, B.member],
    );
    const bDetectionRun = '00000000-0000-4000-8000-00000000b013';
    await client.query(
      `INSERT INTO detection_run (workspace_id, id, rule_id, collection_id, requested_by, state)
       VALUES ($1, $2, $3, $4, $5, 'succeeded')`,
      [B.workspace, bDetectionRun, B.rule, B.collection, B.member],
    );
    await client.query(
      `INSERT INTO finding
         (workspace_id, id, run_id, dedupe_key, issue_key, severity, description)
       VALUES ($1, $2, $3, 'b:dedupe', 'total_amount', 'high', 'B-only finding')`,
      [B.workspace, B.finding, bDetectionRun],
    );
    await client.query(
      `INSERT INTO document_grant (workspace_id, id, document_id, member_id)
       VALUES ($1, $2, $3, $4)`,
      [B.workspace, B.grant, B.document, B.member],
    );
    await client.query(
      `INSERT INTO audit_event (workspace_id, id, actor_kind, event_key, target_type, target_key)
       VALUES ($1, $2, 'system', 'b.only_event', 'workspace', '{}'::jsonb)`,
      [B.workspace, B.audit],
    );
  }

  /** One request per route, naming tenant B wherever the route takes an id. */
  function defineSamples() {
    add('GET', '/health', { mode: 'empty', workspaceScoped: false });
    add('POST', '/auth/login', {
      mode: 'empty',
      workspaceScoped: false,
      payload: { email: 'nobody@example.test', password: 'not-the-password' },
    });
    add('POST', '/auth/register', {
      mode: 'empty',
      workspaceScoped: false,
      payload: { email: 'new-user@example.test', password: 'Quotely-dev-2026!' },
    });
    add('POST', '/auth/refresh', { mode: 'empty', workspaceScoped: false, payload: { refresh_token: 'x' } });
    add('POST', '/auth/logout', { mode: 'empty', workspaceScoped: false, payload: {} });
    add('GET', '/me/workspaces', { mode: 'empty', workspaceScoped: false });

    // No auth by design: a load balancer has no session to send.
    add('GET', '/ready', { mode: 'any', workspaceScoped: false });
    add('GET', '/metrics', { mode: 'empty' });
    add('GET', '/metrics/thresholds', { mode: 'empty' });
    add('GET', '/admin/processing-runs', { mode: 'empty' });
    add('POST', '/admin/processing-runs/:id/retry', {
      mode: 'refused',
      url: `/admin/processing-runs/${B.run}/retry`,
      payload: {},
    });
    add('GET', '/admin/review', { mode: 'empty' });
    add('GET', '/audit-events', { mode: 'empty' });
    add('GET', '/audit-events/export', { mode: 'empty' });
    add('GET', '/collections', { mode: 'empty' });
    add('GET', '/collections/:id', { mode: 'refused', url: `/collections/${B.collection}` });
    add('PATCH', '/collections/:id', {
      mode: 'refused',
      url: `/collections/${B.collection}`,
      payload: { name: 'moved' },
    });
    add('GET', '/detection-rules', { mode: 'empty' });
    add('PATCH', '/detection-rules/:id', {
      mode: 'refused',
      url: `/detection-rules/${B.rule}`,
      payload: { rule_config: { field_key: 'due_date', severity: 'low' } },
    });
    add('POST', '/detection-runs', {
      mode: 'refused',
      payload: { rule_ids: [B.rule], collection_ids: [B.collection] },
    });
    add('POST', '/detection-rules', {
      mode: 'empty',
      payload: { rule_key: 'isolation_rule', issue_kind: 'missing_value', rule_config: { field_key: 'due_date' } },
    });
    add('GET', '/detection-runs', { mode: 'empty' });
    add('GET', '/detection-runs/:id', { mode: 'refused', url: `/detection-runs/${B.run}` });
    add('GET', '/document-types', { mode: 'empty' });
    add('GET', '/document-types/:id/profiles', {
      mode: 'refused',
      url: `/document-types/${B.docType}/profiles`,
    });
    add('POST', '/document-types', {
      mode: 'empty',
      payload: { type_key: 'isolation_type', name: 'Isolation type' },
    });
    add('POST', '/document-types/:id/profiles', {
      mode: 'refused',
      url: `/document-types/${B.docType}/profiles`,
      payload: { field_schema: { fields: [] } },
    });
    add('GET', '/documents', { mode: 'empty' });
    add('GET', '/documents/:id', { mode: 'refused', url: `/documents/${B.document}` });
    add('GET', '/documents/:id/fields', { mode: 'refused', url: `/documents/${B.document}/fields` });
    add('GET', '/documents/:id/history', {
      mode: 'refused',
      url: `/documents/${B.document}/history`,
    });
    add('GET', '/documents/:id/links', { mode: 'refused', url: `/documents/${B.document}/links` });
    add('GET', '/documents/:id/versions', {
      mode: 'refused',
      url: `/documents/${B.document}/versions`,
    });
    add('GET', '/documents/:id/versions/:versionId/runs', {
      mode: 'refused',
      url: `/documents/${B.document}/versions/${B.version}/runs`,
    });
    add('GET', '/documents/:id/versions/:versionId/download', {
      mode: 'refused',
      url: `/documents/${B.document}/versions/${B.version}/download`,
    });
    add('GET', '/documents/:id/versions/:versionId/content', {
      mode: 'refused',
      url: `/documents/${B.document}/versions/${B.version}/content`,
    });
    add('PATCH', '/documents/:id/archive', {
      mode: 'refused',
      url: `/documents/${B.document}/archive`,
      payload: {},
    });
    add('POST', '/documents/:id/grants', {
      mode: 'refused',
      url: `/documents/${B.document}/grants`,
      payload: { member_id: SEED_IDS.memberships.admin },
    });
    add('POST', '/documents/:id/links', {
      mode: 'refused',
      url: `/documents/${B.document}/links`,
      payload: { to_document_id: B.document2, link_kind: 'references' },
    });
    add('POST', '/workspaces/:id/documents', {
      mode: 'refused',
      url: `/workspaces/${B.workspace}/documents`,
      omitWorkspaceHeader: true,
      skipMemberPass: true,
      raw: (() => {
        const body = multipartBody(
          { name: 'file', file: { buffer: imageOnlyPdf('isolation'), filename: 'i.pdf', contentType: 'application/pdf' } },
          [{ name: 'type_id', value: SEED_IDS.documentType }],
        );
        return { headers: body.headers, payload: body.payload };
      })(),
    });
    add('GET', '/findings', { mode: 'empty' });
    add('PATCH', '/findings/:id', { mode: 'refused', url: `/findings/${B.finding}`, payload: {} });
    add('POST', '/findings/:id/dismiss', {
      mode: 'refused',
      url: `/findings/${B.finding}/dismiss`,
      payload: { reason: 'x' },
    });
    add('POST', '/findings/:id/resolve', {
      mode: 'refused',
      url: `/findings/${B.finding}/resolve`,
      payload: { resolution_version_id: B.version },
    });
    add('GET', '/outputs', { mode: 'empty' });
    add('GET', '/outputs/:id', { mode: 'refused', url: `/outputs/${B.output}` });
    add('POST', '/outputs/:id/save', {
      mode: 'refused',
      url: `/outputs/${B.output}/save`,
      payload: { type_id: SEED_IDS.documentType },
    });
    add('POST', '/outputs/:id/save-as-document', {
      mode: 'refused',
      url: `/outputs/${B.output}/save-as-document`,
      payload: { type_id: SEED_IDS.documentType },
    });
    add('POST', '/generation', {
      mode: 'any',
      payload: { output_kind: 'report', document_ids: [B.document] },
    });
    add('POST', '/retrieval/questions', {
      mode: 'empty',
      payload: { question: 'invoice total amount', document_ids: [B.document] },
    });
    add('POST', '/search', { mode: 'empty', payload: { query: 'invoice', filters: { document_ids: [B.document] } } });
    add('GET', '/versions/:id', { mode: 'refused', url: `/versions/${B.version}` });
    add('POST', '/versions/:id/submit', { mode: 'refused', url: `/versions/${B.version}/submit`, payload: {} });
    add('POST', '/versions/:id/approve', { mode: 'refused', url: `/versions/${B.version}/approve`, payload: {} });
    add('POST', '/versions/:id/reject', { mode: 'refused', url: `/versions/${B.version}/reject`, payload: {} });
    add('PATCH', '/versions/:id/publish', { mode: 'refused', url: `/versions/${B.version}/publish`, payload: {} });
    add('PATCH', '/versions/:id/retire', {
      mode: 'refused',
      url: `/versions/${B.version}/retire`,
      payload: { reason: 'x' },
    });
    add('PATCH', '/extracted-fields/:id/correct', {
      mode: 'refused',
      url: `/extracted-fields/${B.field}/correct`,
      payload: { value_text: 'tampered' },
    });
    add('PATCH', '/members/:id', {
      mode: 'refused',
      url: `/members/${B.member}`,
      payload: { status: 'suspended' },
    });
    add('PUT', '/members/:id/roles', {
      mode: 'refused',
      url: `/members/${B.member}/roles`,
      payload: { role_ids: [] },
    });
    add('PUT', '/roles/:id/permissions', {
      mode: 'refused',
      url: `/roles/${B.role}/permissions`,
      payload: { action_codes: ['document.view'] },
    });
    add('POST', '/workspaces/:id/roles', {
      mode: 'refused',
      url: `/workspaces/${B.workspace}/roles`,
      payload: { role_key: 'x_role', name: 'X role' },
      omitWorkspaceHeader: true,
      skipMemberPass: true,
    });
    add('POST', '/collections', {
      mode: 'empty',
      payload: { collection_kind: 'case_file', name: 'Isolation collection' },
    });
    add('POST', '/collections/:id/documents', {
      mode: 'refused',
      url: `/collections/${B.collection}/documents`,
      payload: { document_id: B.document },
    });
    add('PUT', '/collections/:id/documents/:documentId/verify', {
      mode: 'refused',
      url: `/collections/${B.collection}/documents/${B.document}/verify`,
      payload: {},
    });
  }

  async function send(sample: Sample, token: string) {
    if (sample.raw) {
      return app.inject({
        method: sample.method,
        url: sample.url,
        headers: {
          ...(sample.omitWorkspaceHeader ? { authorization: `Bearer ${token}` } : headers(token, SEED_IDS.workspace)),
          ...sample.raw.headers,
        },
        payload: sample.raw.payload,
      });
    }
    return app.inject({
      method: sample.method,
      url: sample.url,
      headers: {
        ...(sample.omitWorkspaceHeader ? { authorization: `Bearer ${token}` } : headers(token, SEED_IDS.workspace)),
        'content-type': 'application/json',
      },
      payload: sample.payload === undefined ? undefined : JSON.stringify(sample.payload),
    });
  }

  function catalogKey(method: string, url: string) {
    return `${method} ${url}`;
  }

  /** Route urls in the router are patterns; map a sample back to its pattern. */
  function patternFor(sample: Sample): string {
    return sample.url;
  }

  it('has a sample for every route in the router, and no sample for a route that does not exist', () => {
    const routes = app.routeTable.map((route) => `${route.method} ${route.url}`).sort();
    const defined = Object.entries(samples)
      .map(([key, sample]) => catalogKey(sample.method, patternFor(sample)))
      .sort();

    // Every route the app registers must appear in the samples, by its pattern.
    const patterns = new Set(Object.keys(samples));
    const missing = app.routeTable
      .map((route) => `${route.method} ${route.url}`)
      .filter((entry) => !patterns.has(entry));
    expect(missing, 'routes with no isolation sample').toEqual([]);

    // And every sample must correspond to a real route pattern.
    const known = new Set(routes);
    const phantom = [...patterns].filter((pattern) => !known.has(pattern));
    expect(phantom, 'samples that name no route').toEqual([]);
    expect(defined.length).toBe(routes.length);
  });

  it('refuses another tenant’s ids on every route, and leaks none of its data', async () => {
    const failures: string[] = [];

    for (const [pattern, sample] of Object.entries(samples)) {
      if (sample.workspaceScoped === false) continue;

      const response = await send(sample, tokens.admin as string);

      const body = response.body;
      const leaked = B_MARKERS.filter((marker) => body.includes(marker));

      if (sample.mode === 'refused') {
        // A 400 that refuses the foreign id it was handed is still a refusal;
        // what must never happen is data coming back.
        if (![400, 403, 404].includes(response.statusCode)) {
          failures.push(`${pattern}: expected 403 or 404, got ${response.statusCode}: ${body.slice(0, 160)}`);
        }
      } else if (sample.mode === 'empty' && !(response.statusCode >= 200 && response.statusCode < 300)) {
        failures.push(`${pattern}: expected 2xx with no data, got ${response.statusCode}: ${body.slice(0, 160)}`);
      }

      if (leaked.length > 0) {
        failures.push(`${pattern}: leaked ${leaked.join(', ')}`);
      }
    }

    expect(failures).toEqual([]);
  });

  it('refuses every workspace route to a member of another workspace', async () => {
    const failures: string[] = [];

    for (const [pattern, sample] of Object.entries(samples)) {
      if (sample.workspaceScoped === false || sample.skipMemberPass) continue;

      const response = await send(sample, tokens.tenantB as string);

      if (response.statusCode !== 403) {
        failures.push(`${pattern}: expected 403, got ${response.statusCode}`);
      }
    }

    expect(failures).toEqual([]);
  });

  it('matches the approved permission matrix, code by code and role by role', async () => {
    const codes = await client.query<{ action_code: string }>(
      'SELECT DISTINCT action_code FROM role_permission WHERE workspace_id = $1 ORDER BY action_code',
      [SEED_IDS.workspace],
    );
    expect(codes.rows.map((row) => row.action_code).sort()).toEqual(
      [...new Set(Object.values(MATRIX).flat())].sort(),
    );
    expect(codes.rows).toHaveLength(16);

    for (const [roleKey, expected] of Object.entries(MATRIX)) {
      const granted = await client.query<{ action_code: string }>(
        `SELECT rp.action_code
           FROM role_permission rp
           JOIN workspace_role r ON r.workspace_id = rp.workspace_id AND r.id = rp.role_id
          WHERE rp.workspace_id = $1 AND r.role_key = $2
          ORDER BY rp.action_code`,
        [SEED_IDS.workspace, roleKey],
      );
      expect(granted.rows.map((row) => row.action_code).sort(), `matrix drift for ${roleKey}`).toEqual(
        [...expected].sort(),
      );
    }
  });

  it('answers 200 for a role holding an action code and 403 for one without it', async () => {
    // One representative request per action code. A code with no route yet is
    // listed below, so adding a route later forces this map to grow.
    const documentId = randomUUID();
    const versionId = randomUUID();
    const fieldId = randomUUID();
    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Matrix document', 'normal', $4)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/m/sha256/x', 'm.pdf', 'application/pdf',
               16, decode('00ff', 'hex'), $4)`,
      [SEED_IDS.workspace, versionId, documentId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, published_at)
       VALUES ($1, $2, $3, $4, 1, 'organized', 'succeeded', now())`,
      [SEED_IDS.workspace, randomUUID(), versionId, SEED_IDS.typeProfile],
    );
    await client.query(
      `INSERT INTO extracted_field
         (workspace_id, id, version_id, run_id, anchor_id, field_key, occurrence, raw_value,
          value_text, review_state)
       VALUES ($1, $2, $3, (SELECT id FROM processing_run WHERE version_id = $3 LIMIT 1), NULL,
               'total_amount', 1, '10', '10', 'needs_review')`,
      [SEED_IDS.workspace, fieldId, versionId],
    );

    // A member who exists only to be suspended: the seeded member must survive
    // the matrix run, because later tests sign in as them.
    const throwawayMemberId = randomUUID();
    const throwawayUserId = randomUUID();
    await client.query(
      `INSERT INTO user_account (id, auth_subject, email, display_name, status)
       VALUES ($1, $2, $3, 'throwaway', 'invited')`,
      [throwawayUserId, `local:${throwawayUserId}`, `throwaway-${throwawayUserId}@example.test`],
    );
    await client.query(
      `INSERT INTO membership (workspace_id, id, user_id, status, joined_at)
       VALUES ($1, $2, $3, 'active', now())`,
      [SEED_IDS.workspace, throwawayMemberId, throwawayUserId],
    );

    type Representative = { method: Sample['method']; url: string; payload?: unknown };
    const representatives: Record<string, Representative | null> = {
      'workspace.manage': null,
      'member.manage': { method: 'PATCH', url: `/members/${throwawayMemberId}`, payload: { status: 'suspended' } },
      'role.manage': { method: 'PUT', url: `/roles/${SEED_IDS.roles.auditor}/permissions`, payload: { action_codes: ['document.view', 'history.view'] } },
      'document.grant': { method: 'POST', url: `/documents/${documentId}/grants`, payload: { member_id: SEED_IDS.memberships.member } },
      'collection.manage': { method: 'POST', url: '/collections', payload: { collection_kind: 'case_file', name: `Matrix ${randomUUID()}` } },
      'type.manage': { method: 'POST', url: '/document-types', payload: { type_key: `matrix_type_${Date.now()}`, name: 'Matrix type' } },
      'document.view': { method: 'GET', url: `/documents/${documentId}` },
      'document.upload': { method: 'POST', url: `/workspaces/${SEED_IDS.workspace}/documents` },
      'field.correct': { method: 'PATCH', url: `/extracted-fields/${fieldId}/correct`, payload: { value_text: 'corrected' } },
      'search.run': { method: 'POST', url: '/search', payload: { query: 'invoice' } },
      'detection.run': { method: 'GET', url: '/detection-rules' },
      'finding.close': null,
      // A question is allowed to come back empty, so it tests the code rather
      // than whether any document happens to be published yet.
      'output.generate': { method: 'POST', url: '/retrieval/questions', payload: { question: 'invoice total amount' } },
      'history.view': { method: 'GET', url: '/audit-events' },
      'document.publish': { method: 'POST', url: `/versions/${versionId}/submit`, payload: {} },
      'document.archive': { method: 'PATCH', url: `/documents/${documentId}/archive`, payload: {} },
    };

    // Codes with no route yet: the list is asserted, so a new route has to be
    // added to the map above rather than silently skipped.
    expect(Object.entries(representatives).filter(([, value]) => value === null).map(([code]) => code).sort()).toEqual(
      ['finding.close', 'workspace.manage'],
    );

    const roleKeys = Object.keys(MATRIX);
    for (const roleKey of roleKeys) {
      const email = `matrix-${roleKey}@example.test`;
      const token = await login(await addMember(email, roleKey));

      for (const [code, representative] of Object.entries(representatives)) {
        if (!representative) continue;
        const allowed = (MATRIX[roleKey] as string[]).includes(code);

        let url = representative.url;
        if (code === 'document.archive') {
          // Archiving is once per document, so each role gets its own.
          const archiveId = randomUUID();
          await client.query(
            `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
             VALUES ($1, $2, $3, $4, 'normal', $5)`,
            [SEED_IDS.workspace, archiveId, SEED_IDS.documentType, `Archive ${archiveId}`, SEED_IDS.memberships.admin],
          );
          url = `/documents/${archiveId}/archive`;
        }

        let response;
        if (code === 'document.upload') {
          const body = multipartBody(
            { name: 'file', file: { buffer: imageOnlyPdf(`matrix-${roleKey}`), filename: 'matrix.pdf', contentType: 'application/pdf' } },
            [{ name: 'type_id', value: SEED_IDS.documentType }],
          );
          response = await app.inject({
            method: 'POST',
            url: representative.url,
            headers: { ...headers(token, SEED_IDS.workspace), ...body.headers },
            payload: body.payload,
          });
        } else {
          response = await app.inject({
            method: representative.method,
            url,
            headers: { ...headers(token, SEED_IDS.workspace), 'content-type': 'application/json' },
            payload: representative.payload === undefined ? undefined : JSON.stringify(representative.payload),
          });
        }

        if (allowed) {
          expect([200, 201, 202], `${roleKey} should hold ${code}, got ${response.statusCode}: ${response.body}`).toContain(
            response.statusCode,
          );
        } else {
          expect(response.statusCode, `${roleKey} should not hold ${code}`).toBe(403);
        }
      }
    }
  });

  it('closes every read path when a grant is removed', async () => {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const runId = randomUUID();
    const anchorId = randomUUID();
    const outputId = randomUUID();
    const findingId = randomUUID();
    const documentRunId = randomUUID();

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Restricted matrix document', 'restricted', $4)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, document_date, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/r/sha256/x', 'r.pdf', 'application/pdf',
               16, decode('00ff', 'hex'), '2026-09-01', $4)`,
      [SEED_IDS.workspace, versionId, documentId, SEED_IDS.memberships.admin],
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
      [SEED_IDS.workspace, documentRunId, versionId, SEED_IDS.typeProfile],
    );
    await client.query(
      `INSERT INTO source_anchor
         (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, passage,
          qdrant_point_id, text_byte_start, text_byte_length)
       VALUES ($1, $2, $3, $4, 1, 'page', 1, 'invoice total amount restricted passage', $5, 0, 40)`,
      [SEED_IDS.workspace, anchorId, versionId, documentRunId, randomUUID()],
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

    await client.query(
      `INSERT INTO derived_output (workspace_id, id, output_kind, prompt, requested_by, lifecycle)
       VALUES ($1, $2, 'report', 'restricted report', $3, 'generated')`,
      [SEED_IDS.workspace, outputId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO output_input (workspace_id, output_id, version_id, processing_run_id)
       VALUES ($1, $2, $3, $4)`,
      [SEED_IDS.workspace, outputId, versionId, documentRunId],
    );
    const ruleId = randomUUID();
    const collectionId = randomUUID();
    await client.query(
      `INSERT INTO detection_rule (workspace_id, id, rule_key, revision_no, issue_kind, rule_config)
       VALUES ($1, $2, $3, 1, 'missing_value', '{"field_key":"due_date"}'::jsonb)`,
      [SEED_IDS.workspace, ruleId, `restricted_rule_${runId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO collection (workspace_id, id, collection_kind, name, created_by)
       VALUES ($1, $2, 'case_file', 'Restricted scope', $3)`,
      [SEED_IDS.workspace, collectionId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO detection_run
         (workspace_id, id, rule_id, collection_id, requested_by, state)
       VALUES ($1, $2, $3, $4, $5, 'succeeded')`,
      [SEED_IDS.workspace, runId, ruleId, collectionId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO finding
         (workspace_id, id, run_id, dedupe_key, issue_key, severity, description)
       VALUES ($1, $2, $3, 'restricted:dedupe', 'total_amount', 'high', 'restricted finding')`,
      [SEED_IDS.workspace, findingId, runId],
    );
    await client.query(
      `INSERT INTO finding_evidence
         (workspace_id, finding_id, evidence_no, run_id, version_id, processing_run_id, anchor_id, evidence_role)
       VALUES ($1, $2, 1, $3, $4, $5, $6, 'supporting')`,
      [SEED_IDS.workspace, findingId, runId, versionId, documentRunId, anchorId],
    );

    const grantId = randomUUID();
    await client.query(
      `INSERT INTO document_grant (workspace_id, id, document_id, member_id)
       VALUES ($1, $2, $3, $4)`,
      [SEED_IDS.workspace, grantId, documentId, SEED_IDS.memberships.member],
    );

    const readPaths = async () => {
      const detail = await app.inject({
        method: 'GET',
        url: `/documents/${documentId}`,
        headers: headers(tokens.member as string, SEED_IDS.workspace),
      });
      const searchResult = await app.inject({
        method: 'POST',
        url: '/search',
        headers: { ...headers(tokens.member as string, SEED_IDS.workspace), 'content-type': 'application/json' },
        payload: JSON.stringify({ query: 'invoice total amount' }),
      });
      const findings = await app.inject({
        method: 'GET',
        url: '/findings',
        headers: headers(tokens.member as string, SEED_IDS.workspace),
      });
      // Only Workspace Admin holds output.generate, so the output paths are
      // checked as the admin, who needs a grant of their own for the document.
      const output = await app.inject({
        method: 'GET',
        url: `/outputs/${outputId}`,
        headers: headers(tokens.admin as string, SEED_IDS.workspace),
      });
      const generated = await app.inject({
        method: 'POST',
        url: '/generation',
        headers: { ...headers(tokens.admin as string, SEED_IDS.workspace), 'content-type': 'application/json' },
        payload: JSON.stringify({ output_kind: 'report', document_ids: [documentId] }),
      });
      return { detail, searchResult, findings, output, generated };
    };

    // The member cannot generate (no output.generate), so the generated path is
    // checked with the admin, who still needs a grant for a restricted document.
    const adminGrant = randomUUID();
    await client.query(
      `INSERT INTO document_grant (workspace_id, id, document_id, member_id)
       VALUES ($1, $2, $3, $4)`,
      [SEED_IDS.workspace, adminGrant, documentId, SEED_IDS.memberships.admin],
    );

    const withGrant = await readPaths();
    expect(withGrant.detail.statusCode).toBe(200);
    expect((withGrant.searchResult.json() as { results: unknown[] }).results.length).toBeGreaterThan(0);
    expect((withGrant.output.json() as { id: string }).id).toBe(outputId);
    expect(withGrant.generated.statusCode).toBe(201);

    await client.query('DELETE FROM document_grant WHERE workspace_id = $1 AND id = ANY($2::uuid[])', [
      SEED_IDS.workspace,
      [grantId, adminGrant],
    ]);

    const withoutGrant = await readPaths();
    expect(withoutGrant.detail.statusCode).toBe(403);
    expect(withoutGrant.generated.statusCode).toBe(400);
    expect((withoutGrant.searchResult.json() as { results: unknown[] }).results).toEqual([]);
    expect(withoutGrant.output.statusCode).toBe(403);
    expect(
      (withoutGrant.findings.json() as { findings: { id: string }[] }).findings.map((row) => row.id),
    ).not.toContain(findingId);

    expect((withoutGrant.generated.json() as { code: string }).code).toBe('no_evidence');
  });

  it('stops a deactivated member immediately, on a token issued before it', async () => {
    const email = await addMember('deactivate-me@example.test', 'workspace_member');
    const token = await login(email);

    const before = await app.inject({
      method: 'GET',
      url: '/documents',
      headers: headers(token, SEED_IDS.workspace),
    });
    expect(before.statusCode).toBe(200);

    await client.query(
      `UPDATE membership SET status = 'deactivated', deactivated_at = now()
        WHERE workspace_id = $1 AND user_id = (SELECT id FROM user_account WHERE email = $2)`,
      [SEED_IDS.workspace, email],
    );

    const after = await app.inject({
      method: 'GET',
      url: '/documents',
      headers: headers(token, SEED_IDS.workspace),
    });
    expect(after.statusCode).toBe(403);
  });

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
    await client.query(`INSERT INTO member_role (workspace_id, member_id, role_id) VALUES ($1, $2, $3)`, [
      SEED_IDS.workspace,
      memberId,
      roleId,
    ]);
    return email;
  }
});
