import { WorkspaceScope, type Queryable } from '@quotely/db';

export interface DocumentVersionRow {
  id: string;
  document_id: string;
  revision_no: number;
  origin: string;
  file_ref: string;
  filename: string;
  media_type: string;
  byte_size: string;
  sha256: Buffer;
  document_date: string | null;
  created_by: string;
  created_at: Date;
}

const COLUMNS =
    'id, document_id, revision_no, origin, file_ref, filename, media_type, byte_size, sha256, document_date, created_by, created_at';

export interface NewVersion {
  id: string;
  documentId: string;
  revisionNo: number;
  origin: string;
  fileRef: string;
  filename: string;
  mediaType: string;
  byteSize: number;
  sha256Hex: string;
  documentDate: string | null;
  createdBy: string;
}

export async function createVersion(
  db: Queryable,
  workspaceId: string,
  version: NewVersion,
): Promise<DocumentVersionRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<DocumentVersionRow>(
    `INSERT INTO document_version
       (workspace_id, id, document_id, revision_no, origin, file_ref, filename,
        media_type, byte_size, sha256, document_date, created_by)
     VALUES ($ws, $1, $2, $3, $4, $5, $6, $7, $8, decode($9, 'hex'), $10, $11)
     RETURNING ${COLUMNS}`,
    [
      version.id,
      version.documentId,
      version.revisionNo,
      version.origin,
      version.fileRef,
      version.filename,
      version.mediaType,
      version.byteSize,
      version.sha256Hex,
      version.documentDate,
      version.createdBy,
    ],
  );
  return row as DocumentVersionRow;
}

export interface DuplicateMatch {
  document_id: string;
  version_id: string;
  title: string;
}

/** the duplicate check of the whole workspace same bytes, same hash */
export async function findVersionBySha256(
  db: Queryable,
  workspaceId: string,
  sha256Hex: string,
): Promise<DuplicateMatch | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<DuplicateMatch>(
    `SELECT v.document_id, v.id AS version_id, d.title
       FROM document_version v
       JOIN document d ON d.workspace_id = v.workspace_id AND d.id = v.document_id
      WHERE v.workspace_id = $ws AND v.sha256 = decode($1, 'hex')
      ORDER BY v.created_at
      LIMIT 1`,
    [sha256Hex],
  );
}

export async function listVersions(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<DocumentVersionRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<DocumentVersionRow>(
    `SELECT ${COLUMNS}
       FROM document_version
      WHERE workspace_id = $ws AND document_id = $1
      ORDER BY revision_no DESC`,
    [documentId],
  );
}

export async function findVersion(
  db: Queryable,
  workspaceId: string,
  documentId: string,
  versionId: string,
): Promise<DocumentVersionRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<DocumentVersionRow>(
    `SELECT ${COLUMNS}
       FROM document_version
      WHERE workspace_id = $ws AND document_id = $1 AND id = $2`,
    [documentId, versionId],
  );
}

export async function nextRevisionNo(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<number> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<{ next: string }>(
    `SELECT (COALESCE(MAX(revision_no), 0) + 1)::text AS next
       FROM document_version
      WHERE workspace_id = $ws AND document_id = $1`,
    [documentId],
  );
  return Number.parseInt(row?.next ?? '1', 10);
}

/** Any version in the workspace, for a reference that is not tied to one document. */
export async function findAnyVersion(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<DocumentVersionRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<DocumentVersionRow>(
    `SELECT ${COLUMNS} FROM document_version WHERE workspace_id = $ws AND id = $1`,
    [versionId],
  );
}

/** a new version starts in draft and it can't be view in search untill it's approved and published */
export async function createVersionControlDraft(
  db: Queryable,
  workspaceId: string,
  versionId: string,
  documentId: string,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `INSERT INTO version_control (workspace_id, version_id, document_id, approval_state)
     VALUES ($ws, $1, $2, 'draft')
     ON CONFLICT (workspace_id, version_id) DO NOTHING`,
    [versionId, documentId],
  );
}
