import { WorkspaceScope, type Queryable } from '@quotely/db';

/**
 Document Version Lifecycle that check if it's still draft, approved, rejected or published
 */

export type ApprovalState = 'draft' | 'approved' | 'rejected';

export interface VersionControlRow {
  version_id: string;
  document_id: string;
  approval_state: ApprovalState;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  effective_from: Date | null;
  published_by: string | null;
  published_at: Date | null;
  retired_at: Date | null;
}

const COLUMNS = `version_id, document_id, approval_state, decided_by, decided_at, decision_note,
  effective_from, published_by, published_at, retired_at`;

export async function findControl(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<VersionControlRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<VersionControlRow>(
    `SELECT ${COLUMNS} FROM version_control WHERE workspace_id = $ws AND version_id = $1`,
    [versionId],
  );
}

export async function listControls(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<VersionControlRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<VersionControlRow>(
    `SELECT ${COLUMNS}
       FROM version_control
      WHERE workspace_id = $ws AND document_id = $1
      ORDER BY published_at DESC NULLS LAST, version_id`,
    [documentId],
  );
}

/** A version starts in draft the moment it exists; this makes that row exist. */
export async function ensureDraft(
  db: Queryable,
  workspaceId: string,
  versionId: string,
  documentId: string,
): Promise<VersionControlRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `INSERT INTO version_control (workspace_id, version_id, document_id, approval_state)
     VALUES ($ws, $1, $2, 'draft')
     ON CONFLICT (workspace_id, version_id) DO NOTHING`,
    [versionId, documentId],
  );
  return (await findControl(db, workspaceId, versionId)) as VersionControlRow;
}

export async function decide(
  db: Queryable,
  workspaceId: string,
  input: {
    versionId: string;
    state: 'approved' | 'rejected';
    decidedBy: string;
    note: string | null;
  },
): Promise<VersionControlRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<VersionControlRow>(
    `UPDATE version_control
        SET approval_state = $2, decided_by = $3, decided_at = now(), decision_note = $4
      WHERE workspace_id = $ws AND version_id = $1
      RETURNING ${COLUMNS}`,
    [input.versionId, input.state, input.decidedBy, input.note],
  );
  return row as VersionControlRow;
}

export async function publish(
  db: Queryable,
  workspaceId: string,
  input: { versionId: string; publishedBy: string; effectiveFrom: Date },
): Promise<VersionControlRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<VersionControlRow>(
    `UPDATE version_control
        SET published_at = now(), published_by = $2, effective_from = $3
      WHERE workspace_id = $ws AND version_id = $1
      RETURNING ${COLUMNS}`,
    [input.versionId, input.publishedBy, input.effectiveFrom],
  );
  return row as VersionControlRow;
}

export async function retire(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<VersionControlRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<VersionControlRow>(
    `UPDATE version_control
        SET retired_at = now()
      WHERE workspace_id = $ws AND version_id = $1
      RETURNING ${COLUMNS}`,
    [versionId],
  );
  return row as VersionControlRow;
}

/** The version of this document that is published and not retired, if any. */
export async function findLivePublished(
  db: Queryable,
  workspaceId: string,
  documentId: string,
  exceptVersionId: string,
): Promise<VersionControlRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<VersionControlRow>(
    `SELECT ${COLUMNS}
       FROM version_control
      WHERE workspace_id = $ws
        AND document_id = $1
        AND version_id <> $2
        AND published_at IS NOT NULL
        AND retired_at IS NULL
      ORDER BY published_at DESC`,
    [documentId, exceptVersionId],
  );
}
