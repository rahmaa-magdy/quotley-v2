/**
 * Phase 4: the detection engine, its runs, findings and evidence, against a
 * real Postgres and the real HTTP stack.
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

interface FieldSpec {
  key: string;
  text?: string;
  number?: number;
  date?: string;
  state?: 'confirmed' | 'corrected' | 'needs_review';
}

interface Fixture {
  documentId: string;
  versionId: string;
  processingRunId: string;
  fieldIds: Record<string, string>;
}

describeWithDatabase('phase 4: detection engine and findings', () => {
  let client: Client;
  let app: FastifyInstance;
  let adminToken = '';
  let memberToken = '';
  let collectionId = '';

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 10).catch(() => []);
    await runUp(client);
    await seed(client);

    app = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
      storage: new MemoryStorage(),
      search: new MemorySearch(),
      ai: createStubAiClient(),
    });
    await app.ready();

    adminToken = (await login(ADMIN_EMAIL)).access_token;
    memberToken = (await login(MEMBER_EMAIL)).access_token;

    const created = await app.inject({
      method: 'POST',
      url: '/collections',
      headers: headers(adminToken),
      payload: { collection_kind: 'case_file', name: 'Detection scope' },
    });
    expect(created.statusCode).toBe(201);
    collectionId = (created.json() as { id: string }).id;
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

  /** A document with its version, a published attempt, an anchor and fields. */
  async function makeDocument(title: string, fields: FieldSpec[]): Promise<Fixture> {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const processingRunId = randomUUID();
    const anchorId = randomUUID();
    const fieldIds: Record<string, string> = {};

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, $4, 'normal', $5)`,
      [SEED_IDS.workspace, documentId, SEED_IDS.documentType, title, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename, media_type,
          byte_size, sha256, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 'workspaces/x/sha256/y', 'doc.pdf', 'application/pdf',
               1024, decode('00ff', 'hex'), $4)`,
      [SEED_IDS.workspace, versionId, documentId, SEED_IDS.memberships.admin],
    );
    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, published_at)
       VALUES ($1, $2, $3, $4, 1, 'organized', 'succeeded', now())`,
      [SEED_IDS.workspace, processingRunId, versionId, SEED_IDS.typeProfile],
    );
    await client.query(
      `INSERT INTO source_anchor
         (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, passage,
          text_byte_start, text_byte_length)
       VALUES ($1, $2, $3, $4, 1, 'page', 1, 'evidence passage', 0, 16)`,
      [SEED_IDS.workspace, anchorId, versionId, processingRunId],
    );

    for (const field of fields) {
      const fieldId = randomUUID();
      fieldIds[field.key] = fieldId;
      await client.query(
        `INSERT INTO extracted_field
           (workspace_id, id, version_id, run_id, anchor_id, field_key, occurrence, raw_value,
            value_text, value_number, value_date, review_state)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11)`,
        [
          SEED_IDS.workspace,
          fieldId,
          versionId,
          processingRunId,
          anchorId,
          field.key,
          field.text ?? field.date ?? String(field.number ?? ''),
          field.text ?? null,
          field.number ?? null,
          field.date ?? null,
          field.state ?? 'confirmed',
        ],
      );
    }

    const added = await app.inject({
      method: 'POST',
      url: `/collections/${collectionId}/documents`,
      headers: headers(adminToken),
      payload: { document_id: documentId },
    });
    expect(added.statusCode).toBe(201);

    return { documentId, versionId, processingRunId, fieldIds };
  }

  async function createRule(payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/detection-rules',
      headers: headers(adminToken),
      payload,
    });
  }

  async function runDetection(ruleIds: string[], documentIds?: string[]) {
    return app.inject({
      method: 'POST',
      url: '/detection-runs',
      headers: headers(adminToken),
      payload: { rule_ids: ruleIds, collection_ids: [collectionId], document_ids: documentIds },
    });
  }

  it('stores a rule as validated config and refuses one it cannot evaluate', async () => {
    const denied = await app.inject({
      method: 'POST',
      url: '/detection-rules',
      headers: headers(memberToken),
      payload: {
        rule_key: 'member_rule',
        issue_kind: 'missing_value',
        rule_config: { field_key: 'total_amount' },
      },
    });
    expect(denied.statusCode).toBe(403);

    const invalid = await createRule({
      rule_key: 'broken_rule',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'total_amount' },
    });
    expect(invalid.statusCode).toBe(400);
    expect((invalid.json() as { code: string }).code).toBe('invalid_rule_config');

    const unknownKind = await createRule({
      rule_key: 'odd_rule',
      issue_kind: 'looks_wrong',
      rule_config: { field_key: 'total_amount' },
    });
    expect(unknownKind.statusCode).toBe(400);

    const created = await createRule({
      rule_key: 'total_ceiling',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'total_amount', max: 1000, severity: 'high' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ rule_key: 'total_ceiling', revision_no: 1 });

    // A change writes a new revision and the old one stays.
    const patched = await app.inject({
      method: 'PATCH',
      url: `/detection-rules/${(created.json() as { id: string }).id}`,
      headers: headers(adminToken),
      payload: { rule_config: { field_key: 'total_amount', max: 2000, severity: 'high' } },
    });
    expect(patched.statusCode).toBe(201);
    expect((patched.json() as { revision_no: number }).revision_no).toBe(2);

    const rules = await app.inject({
      method: 'GET',
      url: '/detection-rules',
      headers: headers(adminToken),
    });
    expect((rules.json() as { rules: { rule_key: string; revision_no: number }[] }).rules).toContainEqual(
      expect.objectContaining({ rule_key: 'total_ceiling', revision_no: 2 }),
    );

    // The database refuses an issue_kind outside the five.
    await expect(
      client.query(
        `INSERT INTO detection_rule (workspace_id, id, rule_key, revision_no, issue_kind, rule_config)
         VALUES ($1, $2, 'bad_kind', 1, 'not_a_kind', '{}'::jsonb)`,
        [SEED_IDS.workspace, randomUUID()],
      ),
    ).rejects.toThrow(/invalid input value for enum/);
  });

  it('freezes the inputs it read, so the run can be explained from the run alone', async () => {
    const first = await makeDocument('Freeze A', [
      { key: 'total_amount', number: 1250 },
      { key: 'invoice_number', text: 'INV-FREEZE-1' },
    ]);

    const rule = await createRule({
      rule_key: 'freeze_ceiling',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'total_amount', max: 1000, severity: 'medium' },
    });
    const ruleId = (rule.json() as { id: string }).id;

    const started = await runDetection([ruleId], [first.documentId]);
    expect(started.statusCode).toBe(201);
    const run = (started.json() as { runs: { id: string; inputs: number; findings: number }[] }).runs[0];
    expect(run?.inputs).toBe(1);
    expect(run?.findings).toBe(1);

    const detail = await app.inject({
      method: 'GET',
      url: `/detection-runs/${run?.id}`,
      headers: headers(adminToken),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      state: string;
      inputs: { version_id: string; processing_run_id: string; document_id: string }[];
    };
    expect(body.state).toBe('succeeded');
    expect(body.inputs).toHaveLength(1);
    expect(body.inputs[0]?.version_id).toBe(first.versionId);
    expect(body.inputs[0]?.processing_run_id).toBe(first.processingRunId);
    expect(body.inputs[0]?.document_id).toBe(first.documentId);
  });

  it('evaluates against the view, so a correction changes the next run without touching the raw value', async () => {
    const fixture = await makeDocument('Correction case', [
      { key: 'total_amount', number: 5000, state: 'needs_review' },
    ]);

    const rule = await createRule({
      rule_key: 'correction_ceiling',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'total_amount', max: 1000, severity: 'high' },
    });
    const ruleId = (rule.json() as { id: string }).id;

    // Unreviewed: the view returns nothing, so the rule finds nothing to compare.
    const beforeCorrection = await runDetection([ruleId], [fixture.documentId]);
    expect((beforeCorrection.json() as { runs: { findings: number }[] }).runs[0]?.findings).toBe(0);

    const fieldId = fixture.fieldIds.total_amount as string;
    const corrected = await app.inject({
      method: 'PATCH',
      url: `/extracted-fields/${fieldId}/correct`,
      headers: headers(adminToken),
      payload: { value_number: 5000 },
    });
    expect(corrected.statusCode).toBe(200);

    const afterCorrection = await runDetection([ruleId], [fixture.documentId]);
    expect((afterCorrection.json() as { runs: { findings: number }[] }).runs[0]?.findings).toBe(1);

    const raw = await client.query<{ raw_value: string }>(
      `SELECT raw_value FROM extracted_field WHERE workspace_id = $1 AND id = $2`,
      [SEED_IDS.workspace, fieldId],
    );
    expect(raw.rows[0]?.raw_value).toBe('5000');
  });

  it('writes one finding with two evidence rows for a cross-document inconsistency', async () => {
    const a = await makeDocument('Mismatch A', [
      { key: 'invoice_number', text: 'INV-SHARED-9' },
      { key: 'total_amount', number: 1000 },
    ]);
    const b = await makeDocument('Mismatch B', [
      { key: 'invoice_number', text: 'INV-SHARED-9' },
      { key: 'total_amount', number: 1200 },
    ]);

    const rule = await createRule({
      rule_key: 'same_invoice_same_total',
      issue_kind: 'value_mismatch',
      rule_config: { key: 'invoice_number', compare: 'total_amount', tolerance: 1, severity: 'critical' },
    });

    const started = await runDetection([(rule.json() as { id: string }).id], [
      a.documentId,
      b.documentId,
    ]);
    const runId = (started.json() as { runs: { id: string }[] }).runs[0]?.id;

    const report = await app.inject({
      method: 'GET',
      url: `/findings?run_id=${runId}`,
      headers: headers(adminToken),
    });
    expect(report.statusCode).toBe(200);
    const findings = (report.json() as {
      findings: { severity: string; evidence: { version_id: string; evidence_role: string }[] }[];
    }).findings;

    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe('critical');
    expect(findings[0]?.evidence).toHaveLength(2);
    expect(findings[0]?.evidence.map((row) => row.version_id).sort()).toEqual(
      [a.versionId, b.versionId].sort(),
    );
  });

  it('assigns, acknowledges, resolves and dismisses, and keeps them apart in the report', async () => {
    const fixture = await makeDocument('Lifecycle case', [{ key: 'total_amount', number: 9000 }]);
    const rule = await createRule({
      rule_key: 'lifecycle_ceiling',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'total_amount', max: 100, severity: 'medium' },
    });
    const runId = ((await runDetection([(rule.json() as { id: string }).id], [fixture.documentId])).json() as {
      runs: { id: string }[];
    }).runs[0]?.id;

    const listed = await app.inject({
      method: 'GET',
      url: `/findings?run_id=${runId}`,
      headers: headers(adminToken),
    });
    const findingId = (listed.json() as { findings: { id: string }[] }).findings[0]?.id as string;

    const assigned = await app.inject({
      method: 'PATCH',
      url: `/findings/${findingId}`,
      headers: headers(adminToken),
      payload: { assigned_to: SEED_IDS.memberships.admin, due_date: '2027-01-15' },
    });
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json()).toMatchObject({ review_state: 'acknowledged', due_date: '2027-01-15' });

    const resolveWithoutVersion = await app.inject({
      method: 'POST',
      url: `/findings/${findingId}/resolve`,
      headers: headers(adminToken),
      payload: { resolution_note: 'fixed' },
    });
    expect(resolveWithoutVersion.statusCode).toBe(400);

    const resolved = await app.inject({
      method: 'POST',
      url: `/findings/${findingId}/resolve`,
      headers: headers(adminToken),
      payload: { resolution_version_id: fixture.versionId, resolution_note: 'Corrected in the renewal' },
    });
    expect(resolved.statusCode).toBe(200);
    expect(resolved.json()).toMatchObject({
      review_state: 'resolved',
      resolution_version_id: fixture.versionId,
    });

    // A second finding, dismissed with a reason.
    const second = await makeDocument('Dismiss case', [{ key: 'total_amount', number: 9500 }]);
    const secondRun = ((await runDetection([(rule.json() as { id: string }).id], [second.documentId])).json() as {
      runs: { id: string }[];
    }).runs[0]?.id;
    const secondFinding = ((
      await app.inject({ method: 'GET', url: `/findings?run_id=${secondRun}`, headers: headers(adminToken) })
    ).json() as { findings: { id: string }[] }).findings[0]?.id as string;

    const dismissWithoutReason = await app.inject({
      method: 'POST',
      url: `/findings/${secondFinding}/dismiss`,
      headers: headers(adminToken),
      payload: {},
    });
    expect(dismissWithoutReason.statusCode).toBe(400);

    const dismissed = await app.inject({
      method: 'POST',
      url: `/findings/${secondFinding}/dismiss`,
      headers: headers(adminToken),
      payload: { reason: 'Vendor confirmed the amount verbally' },
    });
    expect(dismissed.statusCode).toBe(200);
    expect(dismissed.json()).toMatchObject({ review_state: 'dismissed' });

    const resolvedList = await app.inject({
      method: 'GET',
      url: '/findings?review_state=resolved&limit=200',
      headers: headers(adminToken),
    });
    const dismissedList = await app.inject({
      method: 'GET',
      url: '/findings?review_state=dismissed&limit=200',
      headers: headers(adminToken),
    });
    expect(
      (resolvedList.json() as { findings: { id: string }[] }).findings.some((f) => f.id === findingId),
    ).toBe(true);
    expect(
      (dismissedList.json() as { findings: { id: string }[] }).findings.some((f) => f.id === findingId),
    ).toBe(false);
  });

  it('leaves a past run exactly as it was when a correction lands', async () => {
    const fixture = await makeDocument('Immutable run', [{ key: 'total_amount', number: 7000 }]);
    const rule = await createRule({
      rule_key: 'immutable_ceiling',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'total_amount', max: 100, severity: 'low' },
    });
    const ruleId = (rule.json() as { id: string }).id;

    const firstRunId = ((await runDetection([ruleId], [fixture.documentId])).json() as {
      runs: { id: string }[];
    }).runs[0]?.id as string;

    const before = await app.inject({
      method: 'GET',
      url: `/findings?run_id=${firstRunId}`,
      headers: headers(adminToken),
    });
    const beforeFindings = (before.json() as { findings: unknown[] }).findings;

    await app.inject({
      method: 'PATCH',
      url: `/extracted-fields/${fixture.fieldIds.total_amount}/correct`,
      headers: headers(adminToken),
      payload: { value_number: 50 },
    });

    const secondRun = await runDetection([ruleId], [fixture.documentId]);
    expect((secondRun.json() as { runs: { findings: number }[] }).runs[0]?.findings).toBe(0);

    const after = await app.inject({
      method: 'GET',
      url: `/findings?run_id=${firstRunId}`,
      headers: headers(adminToken),
    });
    expect((after.json() as { findings: unknown[] }).findings).toEqual(beforeFindings);
  });

  it('filters the report by severity, assignee and document', async () => {
    const fixture = await makeDocument('Filter case', [
      { key: 'total_amount', number: 88000 },
      { key: 'invoice_number', text: 'INV-FILTER-1' },
    ]);

    const rule = await createRule({
      rule_key: 'filter_ceiling',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'total_amount', max: 1000, severity: 'critical' },
    });
    const ruleId = (rule.json() as { id: string }).id;

    const runId = ((await runDetection([ruleId], [fixture.documentId])).json() as {
      runs: { id: string }[];
    }).runs[0]?.id as string;

    const findingId = ((
      await app.inject({ method: 'GET', url: `/findings?run_id=${runId}`, headers: headers(adminToken) })
    ).json() as { findings: { id: string }[] }).findings[0]?.id as string;

    await app.inject({
      method: 'PATCH',
      url: `/findings/${findingId}`,
      headers: headers(adminToken),
      payload: { assigned_to: SEED_IDS.memberships.member },
    });

    const bySeverity = await app.inject({
      method: 'GET',
      url: '/findings?severity=critical&limit=200',
      headers: headers(adminToken),
    });
    expect(
      (bySeverity.json() as { findings: { id: string }[] }).findings.some((f) => f.id === findingId),
    ).toBe(true);

    const byAssignee = await app.inject({
      method: 'GET',
      url: `/findings?assigned_to=${SEED_IDS.memberships.member}&limit=200`,
      headers: headers(adminToken),
    });
    expect(
      (byAssignee.json() as { findings: { id: string }[] }).findings.some((f) => f.id === findingId),
    ).toBe(true);

    const byDocument = await app.inject({
      method: 'GET',
      url: `/findings?document_id=${fixture.documentId}`,
      headers: headers(adminToken),
    });
    const documentFindings = (byDocument.json() as { findings: { id: string }[] }).findings;
    expect(documentFindings).toHaveLength(1);
    expect(documentFindings[0]?.id).toBe(findingId);

    const byOtherDocument = await app.inject({
      method: 'GET',
      url: `/findings?document_id=${randomUUID()}`,
      headers: headers(adminToken),
    });
    expect((byOtherDocument.json() as { findings: unknown[] }).findings).toHaveLength(0);
  });

  it('runs a rule over a field path that did not exist before, with no code change', async () => {
    const fixture = await makeDocument('New field path', [
      { key: 'shipping_fee', number: 400 },
    ]);

    const rule = await createRule({
      rule_key: 'shipping_fee_ceiling',
      issue_kind: 'out_of_range',
      rule_config: { field_key: 'shipping_fee', max: 100, severity: 'low' },
    });
    expect(rule.statusCode).toBe(201);

    const started = await runDetection([(rule.json() as { id: string }).id], [fixture.documentId]);
    expect((started.json() as { runs: { findings: number }[] }).runs[0]?.findings).toBe(1);
  });
});
