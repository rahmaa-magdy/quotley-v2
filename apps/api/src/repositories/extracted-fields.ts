import { WorkspaceScope, type Queryable } from '@quotely/db';
import type { ExtractedFieldReviewState } from '@quotely/db';

export interface NewExtractedField {
  id: string;
  versionId: string;
  runId: string;
  anchorId: string | null;
  itemKey: string | null;
  fieldKey: string;
  occurrence: number;
  rawValue: string;
  valueText: string | null;
  valueNumber: number | null;
  valueDate: string | null;
  valueBoolean: boolean | null;
  unitCode: string | null;
  currencyCode: string | null;
  confidence: number | null;
}
/** Extracted Fields and review and correct it by the user, store the data and search too */
export async function insertFields(
  db: Queryable,
  workspaceId: string,
  fields: NewExtractedField[],
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  for (const field of fields) {
    await scope.execute(
      `INSERT INTO extracted_field
         (workspace_id, id, version_id, run_id, anchor_id, item_key, field_key, occurrence,
          raw_value, value_text, value_number, value_date, value_boolean, unit_code,
          currency_code, confidence, review_state)
       VALUES ($ws, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'needs_review')`,
      [
        field.id,
        field.versionId,
        field.runId,
        field.anchorId,
        field.itemKey,
        field.fieldKey,
        field.occurrence,
        field.rawValue,
        field.valueText,
        field.valueNumber,
        field.valueDate,
        field.valueBoolean,
        field.unitCode,
        field.currencyCode,
        field.confidence,
      ],
    );
  }
}

export interface ExtractedFieldIdentity {
  id: string;
  version_id: string;
  document_id: string;
  field_key: string;
  review_state: ExtractedFieldReviewState;
  raw_value: string | null;
}

export async function findField(
  db: Queryable,
  workspaceId: string,
  fieldId: string,
): Promise<ExtractedFieldIdentity | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<ExtractedFieldIdentity>(
    `SELECT f.id, f.version_id, v.document_id, f.field_key, f.review_state, f.raw_value
       FROM extracted_field f
       JOIN document_version v ON v.workspace_id = f.workspace_id AND v.id = f.version_id
      WHERE f.workspace_id = $ws AND f.id = $1`,
    [fieldId],
  );
}

export async function correctField(
  db: Queryable,
  workspaceId: string,
  fieldId: string,
  correction: {
    valueText: string | null;
    valueNumber: number | null;
    valueDate: string | null;
    valueBoolean: boolean | null;
    reviewedBy: string;
  },
): Promise<{
  id: string;
  field_key: string;
  review_state: ExtractedFieldReviewState;
  reviewed_text: string | null;
  reviewed_number: string | null;
  reviewed_date: string | null;
  reviewed_boolean: boolean | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
} | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one(
    `UPDATE extracted_field
        SET reviewed_text = $2,
            reviewed_number = $3,
            reviewed_date = $4,
            reviewed_boolean = $5,
            reviewed_by = $6,
            reviewed_at = now(),
            review_state = 'corrected'
      WHERE workspace_id = $ws AND id = $1
      RETURNING id, field_key, review_state, reviewed_text, reviewed_number, reviewed_date,
                reviewed_boolean, reviewed_by, reviewed_at`,
    [
      fieldId,
      correction.valueText,
      correction.valueNumber,
      correction.valueDate,
      correction.valueBoolean,
      correction.reviewedBy,
    ],
  );
}

export interface EffectiveFieldRow {
  extracted_field_id: string;
  version_id: string;
  anchor_id: string | null;
  item_key: string | null;
  field_key: string;
  occurrence: number;
  review_state: ExtractedFieldReviewState;
  value_source: 'reviewed' | 'extracted';
  effective_text: string | null;
  effective_number: string | null;
  effective_date: string | null;
  effective_boolean: boolean | null;
  unit_code: string | null;
  currency_code: string | null;
  confidence: string | null;
}

export async function listEffectiveFields(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<EffectiveFieldRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<EffectiveFieldRow>(
    `SELECT extracted_field_id, version_id, anchor_id, item_key, field_key, occurrence,
            review_state, value_source, effective_text, effective_number, effective_date,
            effective_boolean, unit_code, currency_code, confidence
       FROM v_effective_extracted_field
      WHERE workspace_id = $ws AND version_id = $1
      ORDER BY field_key, occurrence`,
    [versionId],
  );
}

export async function countForVersion(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<number> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<{ count: string }>(
    `SELECT count(*)::text AS count FROM extracted_field WHERE workspace_id = $ws AND version_id = $1`,
    [versionId],
  );
  return Number.parseInt(row?.count ?? '0', 10);
}
