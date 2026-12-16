import { WorkspaceScope, type Queryable } from '@quotely/db';

export interface ProcessingRunRow {
  id: string;
  version_id: string;
  profile_id: string;
  attempt_no: number;
  pipeline_key: string;
  state: string;
  opened_at: Date;
  ended_at: Date | null;
  published_at: Date | null;
  retired_at: Date | null;
  error_text: string | null;
  embedding_model: string | null;
}
/** Processing Runs that track every process the system make to fix a doc 
 and if the process fails, it run allover again not edit the previos one
 */
const COLUMNS =
  'id, version_id, profile_id, attempt_no, pipeline_key, state, opened_at, ended_at, published_at, retired_at, error_text, embedding_model';

export async function startRun(
  db: Queryable,
  workspaceId: string,
  run: { id: string; versionId: string; profileId: string; pipelineKey: string; embeddingModel: string | null },
): Promise<ProcessingRunRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<ProcessingRunRow>(
    `INSERT INTO processing_run
       (workspace_id, id, version_id, profile_id, attempt_no, pipeline_key, state, embedding_model)
     SELECT $ws, $1, $2, $3, COALESCE(MAX(attempt_no), 0) + 1, $4, 'running', $5
       FROM processing_run
      WHERE workspace_id = $ws AND version_id = $2
     RETURNING ${COLUMNS}`,
    [run.id, run.versionId, run.profileId, run.pipelineKey, run.embeddingModel],
  );
  return row as ProcessingRunRow;
}

export async function advanceStep(
  db: Queryable,
  workspaceId: string,
  runId: string,
  pipelineKey: string,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `UPDATE processing_run SET pipeline_key = $1 WHERE workspace_id = $ws AND id = $2`,
    [pipelineKey, runId],
  );
}

export async function failRun(
  db: Queryable,
  workspaceId: string,
  runId: string,
  errorText: string,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `UPDATE processing_run
        SET state = 'failed', error_text = $1, ended_at = now()
      WHERE workspace_id = $ws AND id = $2`,
    [errorText.slice(0, 4000), runId],
  );
}
export async function publishRun(
  db: Queryable,
  workspaceId: string,
  versionId: string,
  runId: string,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `UPDATE processing_run
        SET retired_at = now()
      WHERE workspace_id = $ws AND version_id = $1 AND published_at IS NOT NULL
        AND retired_at IS NULL AND id <> $2`,
    [versionId, runId],
  );
  await scope.execute(
    `UPDATE processing_run
        SET state = 'succeeded', pipeline_key = 'organized', ended_at = now(), published_at = now()
      WHERE workspace_id = $ws AND id = $1`,
    [runId],
  );
}

export async function listRuns(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<ProcessingRunRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<ProcessingRunRow>(
    `SELECT ${COLUMNS}
       FROM processing_run
      WHERE workspace_id = $ws AND version_id = $1
      ORDER BY attempt_no`,
    [versionId],
  );
}

export interface LatestState {
  version_id: string;
  state: string;
  error_text: string | null;
  attempt_no: number;
  pipeline_key: string;
  published_at: Date | null;
  ended_at: Date | null;
}

export async function latestStateForVersion(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<LatestState | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<LatestState>(
    `SELECT version_id, state, error_text, attempt_no, pipeline_key, published_at, ended_at
       FROM processing_run
      WHERE workspace_id = $ws AND version_id = $1
      ORDER BY attempt_no DESC
      LIMIT 1`,
    [versionId],
  );
}

export async function latestStatesForDocument(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<LatestState[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<LatestState>(
    `SELECT DISTINCT ON (r.version_id)
            r.version_id, r.state, r.error_text, r.attempt_no, r.pipeline_key, r.published_at, r.ended_at
       FROM processing_run r
       JOIN document_version v ON v.workspace_id = r.workspace_id AND v.id = r.version_id
      WHERE r.workspace_id = $ws AND v.document_id = $1
      ORDER BY r.version_id, r.attempt_no DESC`,
    [documentId],
  );
}

export interface WorkspaceRunRow extends ProcessingRunRow {
  document_id: string;
  document_title: string;
  filename: string;
}

export async function listWorkspaceRuns(
  db: Queryable,
  workspaceId: string,
  state: string | null,
  limit: number,
): Promise<WorkspaceRunRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<WorkspaceRunRow>(
    `SELECT r.id, r.version_id, r.profile_id, r.attempt_no, r.pipeline_key, r.state,
            r.opened_at, r.ended_at, r.published_at, r.retired_at, r.error_text,
            v.document_id, d.title AS document_title, v.filename
       FROM processing_run r
       JOIN document_version v ON v.workspace_id = r.workspace_id AND v.id = r.version_id
       JOIN document d ON d.workspace_id = v.workspace_id AND d.id = v.document_id
      WHERE r.workspace_id = $ws
        AND ($1::text IS NULL OR r.state = $1)
      ORDER BY r.opened_at DESC
      LIMIT $2`,
    [state, limit],
  );
}

export async function findWorkspaceRun(
  db: Queryable,
  workspaceId: string,
  runId: string,
): Promise<WorkspaceRunRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<WorkspaceRunRow>(
    `SELECT r.id, r.version_id, r.profile_id, r.attempt_no, r.pipeline_key, r.state,
            r.opened_at, r.ended_at, r.published_at, r.retired_at, r.error_text,
            v.document_id, d.title AS document_title, v.filename
       FROM processing_run r
       JOIN document_version v ON v.workspace_id = r.workspace_id AND v.id = r.version_id
       JOIN document d ON d.workspace_id = v.workspace_id AND d.id = v.document_id
      WHERE r.workspace_id = $ws AND r.id = $1`,
    [runId],
  );
}
export async function latestAttemptNo(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<number> {
  const scope = new WorkspaceScope(db, workspaceId);
  const rows = await scope.select<{ attempt_no: number }>(
    `SELECT COALESCE(MAX(attempt_no), 0) AS attempt_no
       FROM processing_run
      WHERE workspace_id = $ws AND version_id = $1`,
    [versionId],
  );
  return rows[0]?.attempt_no ?? 0;
}

export async function jobPendingForVersion(
  db: Queryable,
  schema: string,
  versionId: string,
): Promise<boolean> {
  const rows = await db.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM "${schema}".job
        WHERE name = 'document.process'
          AND state IN ('created', 'retry', 'active')
          AND data->>'version_id' = $1
     ) AS present`,
    [versionId],
  );
  return rows.rows[0]?.present ?? false;
}
