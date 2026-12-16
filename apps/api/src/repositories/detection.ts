import { WorkspaceScope, type Queryable } from '@quotely/db';
import type { FindingReviewState, FindingSeverity, DetectionRuleIssueKind } from '@quotely/db';

export interface RuleRow {
  id: string;
  rule_key: string;
  revision_no: number;
  issue_kind: DetectionRuleIssueKind;
  rule_config: Record<string, unknown>;
  created_at: Date;
}

const RULE_COLUMNS = 'id, rule_key, revision_no, issue_kind, rule_config, created_at';

export async function listRules(db: Queryable, workspaceId: string): Promise<RuleRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<RuleRow>(
    `SELECT DISTINCT ON (rule_key) ${RULE_COLUMNS}
       FROM detection_rule
      WHERE workspace_id = $ws
      ORDER BY rule_key, revision_no DESC`,
  );
}

export async function findRule(
  db: Queryable,
  workspaceId: string,
  ruleId: string,
): Promise<RuleRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<RuleRow>(
    `SELECT ${RULE_COLUMNS} FROM detection_rule WHERE workspace_id = $ws AND id = $1`,
    [ruleId],
  );
}

export async function findLatestRuleByKey(
  db: Queryable,
  workspaceId: string,
  ruleKey: string,
): Promise<RuleRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<RuleRow>(
    `SELECT ${RULE_COLUMNS} FROM detection_rule
      WHERE workspace_id = $ws AND rule_key = $1
      ORDER BY revision_no DESC LIMIT 1`,
    [ruleKey],
  );
}
export async function createRuleRevision(
  db: Queryable,
  workspaceId: string,
  rule: { id: string; ruleKey: string; issueKind: string; ruleConfig: Record<string, unknown> },
): Promise<RuleRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<RuleRow>(
    `INSERT INTO detection_rule (workspace_id, id, rule_key, revision_no, issue_kind, rule_config)
     SELECT $ws, $1, $2, COALESCE(MAX(revision_no), 0) + 1, $3, $4::jsonb
       FROM detection_rule
      WHERE workspace_id = $ws AND rule_key = $2
     RETURNING ${RULE_COLUMNS}`,
    [rule.id, rule.ruleKey, rule.issueKind, JSON.stringify(rule.ruleConfig)],
  );
  return row as RuleRow;
}

export interface RunRow {
  id: string;
  rule_id: string;
  collection_id: string;
  requested_by: string;
  state: string;
  opened_at: Date;
  evaluated_at: Date | null;
  ended_at: Date | null;
}

const RUN_COLUMNS = 'id, rule_id, collection_id, requested_by, state, opened_at, evaluated_at, ended_at';

export async function createRun(
  db: Queryable,
  workspaceId: string,
  run: { id: string; ruleId: string; collectionId: string; requestedBy: string },
): Promise<RunRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<RunRow>(
    `INSERT INTO detection_run (workspace_id, id, rule_id, collection_id, requested_by, state)
     VALUES ($ws, $1, $2, $3, $4, 'running')
     RETURNING ${RUN_COLUMNS}`,
    [run.id, run.ruleId, run.collectionId, run.requestedBy],
  );
  return row as RunRow;
}

export async function finishRun(
  db: Queryable,
  workspaceId: string,
  runId: string,
  state: 'succeeded' | 'failed',
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `UPDATE detection_run
        SET state = $1, evaluated_at = COALESCE(evaluated_at, now()), ended_at = now()
      WHERE workspace_id = $ws AND id = $2`,
    [state, runId],
  );
}

export async function findRun(
  db: Queryable,
  workspaceId: string,
  runId: string,
): Promise<RunRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<RunRow>(`SELECT ${RUN_COLUMNS} FROM detection_run WHERE workspace_id = $ws AND id = $1`, [
    runId,
  ]);
}

export async function listRuns(
  db: Queryable,
  workspaceId: string,
  limit = 50,
): Promise<RunRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM detection_run WHERE workspace_id = $ws ORDER BY opened_at DESC LIMIT $1`,
    [limit],
  );
}

export interface DetectionInputRow {
  version_id: string;
  processing_run_id: string;
  document_id: string;
}

export async function insertInputs(
  db: Queryable,
  workspaceId: string,
  runId: string,
  inputs: { versionId: string; processingRunId: string }[],
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  for (const input of inputs) {
    await scope.execute(
      `INSERT INTO detection_input (workspace_id, run_id, version_id, processing_run_id)
       VALUES ($ws, $1, $2, $3)
       ON CONFLICT (workspace_id, run_id, version_id) DO NOTHING`,
      [runId, input.versionId, input.processingRunId],
    );
  }
}

export async function listInputs(
  db: Queryable,
  workspaceId: string,
  runId: string,
): Promise<DetectionInputRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<DetectionInputRow>(
    `SELECT i.version_id, i.processing_run_id, v.document_id
       FROM detection_input i
       JOIN document_version v ON v.workspace_id = i.workspace_id AND v.id = i.version_id
      WHERE i.workspace_id = $ws AND i.run_id = $1
      ORDER BY i.version_id`,
    [runId],
  );
}

export interface FindingRow {
  id: string;
  run_id: string;
  dedupe_key: string;
  issue_key: string;
  severity: FindingSeverity;
  description: string;
  expected_value: unknown;
  observed_value: unknown;
  assigned_to: string | null;
  due_date: string | null;
  acknowledged_at: Date | null;
  review_state: FindingReviewState;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  resolution_version_id: string | null;
  resolution_note: string | null;
}

const FINDING_COLUMNS =
  'id, run_id, dedupe_key, issue_key, severity, description, expected_value, observed_value, assigned_to, due_date, acknowledged_at, review_state, reviewed_by, reviewed_at, resolution_version_id, resolution_note';

export async function insertFinding(
  db: Queryable,
  workspaceId: string,
  finding: {
    id: string;
    runId: string;
    dedupeKey: string;
    issueKey: string;
    severity: FindingSeverity;
    description: string;
    expectedValue: unknown;
    observedValue: unknown;
  },
): Promise<FindingRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<FindingRow>(
    `INSERT INTO finding
       (workspace_id, id, run_id, dedupe_key, issue_key, severity, description,
        expected_value, observed_value, review_state)
     VALUES ($ws, $1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, 'open')
     ON CONFLICT (workspace_id, dedupe_key) DO NOTHING
     RETURNING ${FINDING_COLUMNS}`,
    [
      finding.id,
      finding.runId,
      finding.dedupeKey,
      finding.issueKey,
      finding.severity,
      finding.description,
      JSON.stringify(finding.expectedValue),
      JSON.stringify(finding.observedValue),
    ],
  );
}

export interface EvidenceRow {
  finding_id: string;
  evidence_no: number;
  run_id: string;
  version_id: string;
  processing_run_id: string;
  anchor_id: string | null;
  extracted_field_id: string | null;
  start_offset: number | null;
  end_offset: number | null;
  evidence_role: string;
  note: string | null;
}

export async function insertEvidence(
  db: Queryable,
  workspaceId: string,
  findingId: string,
  runId: string,
  evidence: {
    versionId: string;
    processingRunId: string;
    anchorId: string | null;
    extractedFieldId: string | null;
    startOffset: number | null;
    endOffset: number | null;
    evidenceRole: string;
    note: string;
  }[],
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  let evidenceNo = 1;
  for (const row of evidence) {
    await scope.execute(
      `INSERT INTO finding_evidence
         (workspace_id, finding_id, evidence_no, run_id, version_id, processing_run_id,
          anchor_id, extracted_field_id, start_offset, end_offset, evidence_role, note)
       VALUES ($ws, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (workspace_id, finding_id, evidence_no) DO NOTHING`,
      [
        findingId,
        evidenceNo,
        runId,
        row.versionId,
        row.processingRunId,
        row.anchorId,
        row.extractedFieldId,
        row.startOffset,
        row.endOffset,
        row.evidenceRole,
        row.note,
      ],
    );
    evidenceNo += 1;
  }
}

export interface ScopedVersionRow {
  version_id: string;
  document_id: string;
  processing_run_id: string;
}

export async function listScopedVersions(
  db: Queryable,
  workspaceId: string,
  collectionId: string,
  documentIds: string[] | null,
): Promise<ScopedVersionRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<ScopedVersionRow>(
    `SELECT v.id AS version_id, v.document_id, r.id AS processing_run_id
       FROM collection_document cd
       JOIN document_version v
         ON v.workspace_id = cd.workspace_id AND v.document_id = cd.document_id
       JOIN processing_run r
         ON r.workspace_id = v.workspace_id AND r.version_id = v.id
      WHERE cd.workspace_id = $ws
        AND cd.collection_id = $1
        AND cd.association_state <> 'rejected'
        AND r.published_at IS NOT NULL
        AND r.retired_at IS NULL
        AND ($2::uuid[] IS NULL OR v.document_id = ANY($2::uuid[]))
      ORDER BY v.document_id`,
    [collectionId, documentIds],
  );
}

export interface FindingFilters {
  runId?: string | null;
  reviewState?: FindingReviewState | null;
  severity?: FindingSeverity | null;
  assignedTo?: string | null;
  documentId?: string | null;
  /** The report never shows a finding whose evidence the member cannot read. */
  memberId: string;
  roleIds: string[];
  limit: number;
  offset: number;
}

export async function listFindings(
  db: Queryable,
  workspaceId: string,
  filters: FindingFilters,
): Promise<FindingRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<FindingRow>(
    `SELECT ${FINDING_COLUMNS.split(', ').map((column) => `f.${column}`).join(', ')}
       FROM finding f
      WHERE f.workspace_id = $ws
        AND ($1::uuid IS NULL OR f.run_id = $1)
        AND ($2::finding_review_state IS NULL OR f.review_state = $2)
        AND ($3::finding_severity IS NULL OR f.severity = $3)
        AND ($4::uuid IS NULL OR f.assigned_to = $4)
        AND ($5::uuid IS NULL OR EXISTS (
              SELECT 1 FROM finding_evidence e
               JOIN document_version v ON v.workspace_id = e.workspace_id AND v.id = e.version_id
              WHERE e.workspace_id = f.workspace_id AND e.finding_id = f.id AND v.document_id = $5))
        AND NOT EXISTS (
              SELECT 1 FROM finding_evidence e2
               JOIN document_version v2 ON v2.workspace_id = e2.workspace_id AND v2.id = e2.version_id
               JOIN document d2 ON d2.workspace_id = v2.workspace_id AND d2.id = v2.document_id
              WHERE e2.workspace_id = f.workspace_id AND e2.finding_id = f.id
                AND d2.visibility = 'restricted'
                AND NOT EXISTS (
                  SELECT 1 FROM document_grant g
                   WHERE g.workspace_id = d2.workspace_id AND g.document_id = d2.id
                     AND (g.member_id = $8 OR (g.role_id IS NOT NULL AND g.role_id = ANY($9::uuid[])))))
      ORDER BY
        CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
        f.review_state,
        f.dedupe_key
      LIMIT $6 OFFSET $7`,
    [
      filters.runId ?? null,
      filters.reviewState ?? null,
      filters.severity ?? null,
      filters.assignedTo ?? null,
      filters.documentId ?? null,
      filters.limit,
      filters.offset,
      filters.memberId,
      filters.roleIds,
    ],
  );
}

export async function listEvidence(
  db: Queryable,
  workspaceId: string,
  findingIds: string[],
): Promise<EvidenceRow[]> {
  if (findingIds.length === 0) return [];
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<EvidenceRow>(
    `SELECT finding_id, evidence_no, run_id, version_id, processing_run_id, anchor_id,
            extracted_field_id, start_offset, end_offset, evidence_role, note
       FROM finding_evidence
      WHERE workspace_id = $ws AND finding_id = ANY($1::uuid[])
      ORDER BY finding_id, evidence_no`,
    [findingIds],
  );
}

export async function findFinding(
  db: Queryable,
  workspaceId: string,
  findingId: string,
): Promise<FindingRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<FindingRow>(
    `SELECT ${FINDING_COLUMNS} FROM finding WHERE workspace_id = $ws AND id = $1`,
    [findingId],
  );
}

/** the finding stays open. */
export async function assignFinding(
  db: Queryable,
  workspaceId: string,
  findingId: string,
  assignment: { assignedTo: string | null; dueDate: string | null },
): Promise<FindingRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<FindingRow>(
    `UPDATE finding
        SET assigned_to = COALESCE($1, assigned_to),
            due_date = COALESCE($2::date, due_date),
            review_state = 'acknowledged',
            acknowledged_at = COALESCE(acknowledged_at, now())
      WHERE workspace_id = $ws AND id = $3
      RETURNING ${FINDING_COLUMNS}`,
    [assignment.assignedTo, assignment.dueDate, findingId],
  );
}

export async function resolveFinding(
  db: Queryable,
  workspaceId: string,
  findingId: string,
  resolution: { versionId: string; note: string | null; reviewedBy: string },
): Promise<FindingRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<FindingRow>(
    `UPDATE finding
        SET review_state = 'resolved',
            resolution_version_id = $1,
            resolution_note = $2,
            reviewed_by = $3,
            reviewed_at = now()
      WHERE workspace_id = $ws AND id = $4
      RETURNING ${FINDING_COLUMNS}`,
    [resolution.versionId, resolution.note, resolution.reviewedBy, findingId],
  );
}

export async function dismissFinding(
  db: Queryable,
  workspaceId: string,
  findingId: string,
  dismissal: { reason: string; reviewedBy: string },
): Promise<FindingRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<FindingRow>(
    `UPDATE finding
        SET review_state = 'dismissed',
            resolution_note = $1,
            reviewed_by = $2,
            reviewed_at = now()
      WHERE workspace_id = $ws AND id = $3
      RETURNING ${FINDING_COLUMNS}`,
    [dismissal.reason, dismissal.reviewedBy, findingId],
  );
}
