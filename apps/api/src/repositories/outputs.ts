import { WorkspaceScope, type Queryable } from '@quotely/db';

/**
 * Derived outputs: not only save the answer, but the doc, versions and Citations too
 */

export type OutputLifecycle = 'draft' | 'generated' | 'saved' | 'archived';
export type ClaimSupportState = 'supported' | 'partial' | 'conflicting' | 'insufficient';

const COLUMNS = `id, output_kind, template_key, title, prompt, model_key, requested_by,
  collection_id, lifecycle, result_version_id, created_at, finished_at`;

export interface OutputRow {
  id: string;
  output_kind: string;
  template_key: string | null;
  title: string | null;
  prompt: string;
  model_key: string | null;
  requested_by: string;
  collection_id: string | null;
  lifecycle: OutputLifecycle;
  result_version_id: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export interface ClaimRow {
  id: string;
  ordinal: number;
  body: string;
  support_state: ClaimSupportState;
}

export interface CitationRow {
  claim_id: string;
  citation_no: number;
  version_id: string;
  processing_run_id: string;
  anchor_id: string;
  start_offset: number | null;
  end_offset: number | null;
}

export interface InputRow {
  version_id: string;
  processing_run_id: string;
}

/** The answer starts as a draft row, so a request that fails leaves a trace of what was asked. */
export async function createOutput(
  db: Queryable,
  workspaceId: string,
  output: {
    id: string;
    outputKind: string;
    templateKey: string | null;
    title: string | null;
    prompt: string;
    requestedBy: string;
    collectionId: string | null;
  },
): Promise<OutputRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<OutputRow>(
    `INSERT INTO derived_output
       (workspace_id, id, output_kind, template_key, title, prompt, requested_by, collection_id, lifecycle)
     VALUES ($ws, $1, $2, $3, $4, $5, $6, $7, 'draft')
     RETURNING ${COLUMNS}`,
    [
      output.id,
      output.outputKind,
      output.templateKey,
      output.title,
      output.prompt,
      output.requestedBy,
      output.collectionId,
    ],
  );
  return row as OutputRow;
}

export async function markGenerated(
  db: Queryable,
  workspaceId: string,
  outputId: string,
  modelKey: string | null,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `UPDATE derived_output
        SET lifecycle = 'generated', model_key = $2, finished_at = now()
      WHERE workspace_id = $ws AND id = $1`,
    [outputId, modelKey],
  );
}

export async function markSaved(
  db: Queryable,
  workspaceId: string,
  outputId: string,
  resultVersionId: string,
  title: string | null,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `UPDATE derived_output
        SET lifecycle = 'saved',
            result_version_id = $2,
            title = coalesce($3, title)
      WHERE workspace_id = $ws AND id = $1`,
    [outputId, resultVersionId, title],
  );
}

export async function insertInputs(
  db: Queryable,
  workspaceId: string,
  outputId: string,
  inputs: InputRow[],
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  for (const input of inputs) {
    await scope.execute(
      `INSERT INTO output_input (workspace_id, output_id, version_id, processing_run_id)
       VALUES ($ws, $1, $2, $3)
       ON CONFLICT (workspace_id, output_id, version_id) DO NOTHING`,
      [outputId, input.version_id, input.processing_run_id],
    );
  }
}

export async function insertClaims(
  db: Queryable,
  workspaceId: string,
  outputId: string,
  claims: {
    id: string;
    ordinal: number;
    body: string;
    supportState: ClaimSupportState;
    citations: {
      citationNo: number;
      versionId: string;
      processingRunId: string;
      anchorId: string;
      startOffset: number | null;
      endOffset: number | null;
    }[];
  }[],
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  for (const claim of claims) {
    await scope.execute(
      `INSERT INTO output_claim (workspace_id, id, output_id, ordinal, body, support_state)
       VALUES ($ws, $1, $2, $3, $4, $5)`,
      [claim.id, outputId, claim.ordinal, claim.body, claim.supportState],
    );
    for (const citation of claim.citations) {
      await scope.execute(
        `INSERT INTO claim_citation
           (workspace_id, claim_id, citation_no, output_id, version_id, processing_run_id,
            anchor_id, start_offset, end_offset)
         VALUES ($ws, $1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          claim.id,
          citation.citationNo,
          outputId,
          citation.versionId,
          citation.processingRunId,
          citation.anchorId,
          citation.startOffset,
          citation.endOffset,
        ],
      );
    }
  }
}

export async function findOutput(
  db: Queryable,
  workspaceId: string,
  outputId: string,
): Promise<OutputRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<OutputRow>(
    `SELECT ${COLUMNS} FROM derived_output WHERE workspace_id = $ws AND id = $1`,
    [outputId],
  );
}

export async function listInputs(
  db: Queryable,
  workspaceId: string,
  outputId: string,
): Promise<InputRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<InputRow>(
    `SELECT version_id, processing_run_id
       FROM output_input
      WHERE workspace_id = $ws AND output_id = $1
      ORDER BY version_id`,
    [outputId],
  );
}

export async function listClaims(
  db: Queryable,
  workspaceId: string,
  outputId: string,
): Promise<ClaimRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<ClaimRow>(
    `SELECT id, ordinal, body, support_state
       FROM output_claim
      WHERE workspace_id = $ws AND output_id = $1
      ORDER BY ordinal`,
    [outputId],
  );
}

export async function listCitations(
  db: Queryable,
  workspaceId: string,
  outputId: string,
): Promise<CitationRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<CitationRow>(
    `SELECT claim_id, citation_no, version_id, processing_run_id, anchor_id, start_offset, end_offset
       FROM claim_citation
      WHERE workspace_id = $ws AND output_id = $1
      ORDER BY claim_id, citation_no`,
    [outputId],
  );
}

export interface OutputListFilters {
  requestedBy: string | null;
  outputKind: string | null;
  createdFrom: string | null;
  createdTo: string | null;
  limit: number;
  offset: number;
}

export async function listOutputs(
  db: Queryable,
  workspaceId: string,
  memberId: string,
  roleIds: string[],
  filters: OutputListFilters,
): Promise<OutputRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<OutputRow>(
    `SELECT ${COLUMNS.split(', ').map((column) => `o.${column}`).join(', ')}
       FROM derived_output o
      WHERE o.workspace_id = $ws
        AND ($1::uuid IS NULL OR o.requested_by = $1)
        AND ($2::text IS NULL OR o.output_kind = $2)
        AND ($3::date IS NULL OR o.created_at >= $3::date)
        AND ($4::date IS NULL OR o.created_at < ($4::date + 1))
        AND NOT EXISTS (
          SELECT 1
            FROM output_input i
            JOIN version_control vc
              ON vc.workspace_id = i.workspace_id AND vc.version_id = i.version_id
            JOIN document_version v
              ON v.workspace_id = vc.workspace_id AND v.id = vc.version_id
            JOIN document d
              ON d.workspace_id = v.workspace_id AND d.id = v.document_id
           WHERE i.workspace_id = o.workspace_id
             AND i.output_id = o.id
             AND NOT (
               vc.approval_state = 'approved'
               AND vc.published_at IS NOT NULL
               AND vc.retired_at IS NULL
               AND d.archived_at IS NULL
               AND (
                 d.visibility = 'normal'
                 OR EXISTS (
                   SELECT 1 FROM document_grant g
                    WHERE g.workspace_id = d.workspace_id
                      AND g.document_id = d.id
                      AND (g.member_id = $5 OR (g.role_id IS NOT NULL AND g.role_id = ANY($6::uuid[])))
                 )
               )
             ))
      ORDER BY o.created_at DESC, o.id
      LIMIT $7 OFFSET $8`,
    [
      filters.requestedBy,
      filters.outputKind,
      filters.createdFrom,
      filters.createdTo,
      memberId,
      roleIds,
      filters.limit,
      filters.offset,
    ],
  );
}

/** the locator of every cited anchor so a saved report can name its sources */
export async function listCitationLocators(
  db: Queryable,
  workspaceId: string,
  anchorIds: string[],
): Promise<
  { anchor_id: string; version_id: string; document_title: string; page_no: number | null; sheet_name: string | null; cell_range: string | null }[]
> {
  if (anchorIds.length === 0) return [];
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select(
    `SELECT a.id AS anchor_id, a.version_id, d.title AS document_title, a.page_no,
            a.sheet_name, a.cell_range
       FROM source_anchor a
       JOIN document_version v ON v.workspace_id = a.workspace_id AND v.id = a.version_id
       JOIN document d ON d.workspace_id = v.workspace_id AND d.id = v.document_id
      WHERE a.workspace_id = $ws AND a.id = ANY($1::uuid[])`,
    [anchorIds],
  );
}
