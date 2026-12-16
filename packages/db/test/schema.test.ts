/**
 * Runs against a real Postgres. It is skipped when no database is configured,
 * so `npm test` still works on a machine without one:
 *
 *   TEST_DATABASE_URL=postgres://quotely:quotely@localhost:5432/quotely_test npm test
 *
 * It migrates up, seeds twice, checks the view, then migrates down and checks
 * that nothing is left behind.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { ALL_ACTION_CODES, ENUM_VALUES, ROLE_MATRIX, TABLE_COUNT } from '../src/constants.js';
import { runDown, runUp } from '../src/migrate.js';
import { SEED_IDS, seed, verifySeed } from '../src/seed.js';

const databaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

describeWithDatabase('baseline schema and seed', () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  it('creates the 28 ERD tables, one view and ten enum types, with no vector type', async () => {
    await runUp(client);

    const ERD_TABLES = [
      'workspace',
      'user_account',
      'membership',
      'workspace_role',
      'role_permission',
      'member_role',
      'document_grant',
      'document_type',
      'type_profile',
      'document',
      'collection',
      'collection_document',
      'document_link',
      'document_version',
      'processing_run',
      'source_anchor',
      'extracted_field',
      'detection_rule',
      'detection_run',
      'detection_input',
      'finding',
      'finding_evidence',
      'derived_output',
      'output_input',
      'output_claim',
      'claim_citation',
      'version_control',
      'audit_event',
    ];
    expect(ERD_TABLES).toHaveLength(TABLE_COUNT);

    const tables = await client.query<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const present = new Set(tables.rows.map((row) => row.table_name));

    for (const table of ERD_TABLES) {
      expect(present.has(table), `missing table ${table}`).toBe(true);
    }

    // Phase 1 adds the refresh-token store; nothing else in the baseline moved.
    expect(present.has('auth_session')).toBe(true);
    expect(present.has('schema_migrations')).toBe(true);

    const views = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.views WHERE table_schema = 'public'`,
    );
    expect(views.rows.map((row) => row.table_name)).toEqual(['v_effective_extracted_field']);

    const enums = await client.query<{ count: string }>(
      `SELECT count(DISTINCT t.typname)::text AS count
         FROM pg_type t
         JOIN pg_enum e ON e.enumtypid = t.oid
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'`,
    );
    expect(Number(enums.rows[0]?.count)).toBe(Object.keys(ENUM_VALUES).length);

    const vector = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_extension WHERE extname = 'vector'`,
    );
    expect(Number(vector.rows[0]?.count)).toBe(0);

    const passwordHash = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM information_schema.columns
        WHERE table_name = 'user_account' AND column_name = 'password_hash'`,
    );
    expect(Number(passwordHash.rows[0]?.count)).toBe(1);
  });

  it('seeds one workspace with five roles and the fixed matrix', async () => {
    const report = await seed(client);

    expect(report.roles).toBe(ROLE_MATRIX.length);
    expect(report.admin_action_codes).toBe(ALL_ACTION_CODES.length);
    expect(report.role_action_codes.workspace_admin).toHaveLength(16);
    expect(report.role_action_codes.reviewer_approver).toHaveLength(7);
    expect(report.role_action_codes.workspace_member).toHaveLength(4);
    expect(report.role_action_codes.auditor).toHaveLength(2);
    expect(report.role_action_codes.user).toHaveLength(2);
  });

  it('leaves no duplicates when the seed runs a second time', async () => {
    const before = await counts(client);
    await seed(client);
    const after = await counts(client);

    expect(after).toEqual(before);
    await expect(verifySeed(client)).resolves.toBeTruthy();
  });

  it('returns one effective value per field, reviewed value winning', async () => {
    const workspaceId = SEED_IDS.workspace;
    const documentId = '00000000-0000-4000-8000-000000000901';
    const versionId = '00000000-0000-4000-8000-000000000902';
    const runId = '00000000-0000-4000-8000-000000000903';
    const anchorId = '00000000-0000-4000-8000-000000000904';

    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, created_by)
       VALUES ($1, $2, $3, 'Smoke invoice', $4)`,
      [workspaceId, documentId, SEED_IDS.documentType, SEED_IDS.memberships.admin],
    );

    await client.query(
      `INSERT INTO document_version
         (workspace_id, id, document_id, revision_no, origin, file_ref, filename,
          media_type, byte_size, sha256, created_by)
       VALUES ($1, $2, $3, 1, 'upload', 's3://quotely-documents/smoke.pdf', 'smoke.pdf',
               'application/pdf', 1024, decode('00ff', 'hex'), $4)`,
      [workspaceId, versionId, documentId, SEED_IDS.memberships.admin],
    );

    await client.query(
      `INSERT INTO processing_run
         (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state)
       VALUES ($1, $2, $3, $4, 1, 'extract-v1', 'published')`,
      [workspaceId, runId, versionId, SEED_IDS.typeProfile],
    );

    await client.query(
      `INSERT INTO source_anchor
         (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, passage)
       VALUES ($1, $2, $3, $4, 1, 'page', 1, 'Total: 25.00')`,
      [workspaceId, anchorId, versionId, runId],
    );

    await client.query(
      `INSERT INTO extracted_field
         (workspace_id, id, version_id, run_id, anchor_id, field_key, raw_value,
          value_number, review_state, reviewed_number)
       VALUES
         ($1, '00000000-0000-4000-8000-000000000911', $2, $3, $4, 'total_amount', '10.00', 10, 'needs_review', NULL),
         ($1, '00000000-0000-4000-8000-000000000912', $2, $3, $4, 'total_amount', '25.00', 20, 'corrected', 25),
         ($1, '00000000-0000-4000-8000-000000000913', $2, $3, $4, 'vendor_name', 'Acme', NULL, 'confirmed', NULL)`,
      [workspaceId, versionId, runId, anchorId],
    );

    await client.query(
      `UPDATE extracted_field SET value_text = 'Acme'
        WHERE workspace_id = $1 AND id = '00000000-0000-4000-8000-000000000913'`,
      [workspaceId],
    );

    const { rows } = await client.query<{
      field_key: string;
      value_source: string;
      effective_number: string | null;
      effective_text: string | null;
    }>(
      `SELECT field_key, value_source, effective_number, effective_text
         FROM v_effective_extracted_field
        WHERE workspace_id = $1 AND version_id = $2
        ORDER BY field_key, value_source`,
      [workspaceId, versionId],
    );

    // The needs_review row is left out: nobody computes on an unreviewed number.
    expect(rows).toHaveLength(2);

    const corrected = rows.find((row) => row.value_source === 'reviewed');
    expect(corrected?.field_key).toBe('total_amount');
    expect(corrected?.effective_number).toBe('25');

    const confirmed = rows.find((row) => row.value_source === 'extracted');
    expect(confirmed?.field_key).toBe('vendor_name');
    expect(confirmed?.effective_text).toBe('Acme');
  });

  it('removes every table, view and enum type on migrate down', async () => {
    const reverted = await runDown(client, 7);
    expect(reverted).toEqual([
      '0007_phase7_governance',
      '0006_phase6_output_indexes',
      '0005_phase5_search',
      '0004_phase4_detection_indexes',
      '0003_phase2_document_indexes',
      '0002_phase1_auth',
      '0001_baseline',
    ]);

    const objects = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name <> 'schema_migrations'`,
    );
    expect(Number(objects.rows[0]?.count)).toBe(0);

    const enums = await client.query<{ count: string }>(
      `SELECT count(DISTINCT t.typname)::text AS count
         FROM pg_type t
         JOIN pg_enum e ON e.enumtypid = t.oid
         JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public'`,
    );
    expect(Number(enums.rows[0]?.count)).toBe(0);
  });
});

async function counts(client: Client): Promise<Record<string, number>> {
  const tables = [
    'workspace',
    'user_account',
    'membership',
    'workspace_role',
    'role_permission',
    'member_role',
    'document_type',
    'type_profile',
  ];
  const result: Record<string, number> = {};
  for (const table of tables) {
    const { rows } = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${table}`,
    );
    result[table] = Number(rows[0]?.count);
  }
  return result;
}
