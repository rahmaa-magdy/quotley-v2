import { WorkspaceScope, type Queryable } from '@quotely/db';
import type { DocumentVisibility } from '@quotely/db';

export interface DocumentRow {
  id: string;
  type_id: string;
  title: string;
  visibility: DocumentVisibility;
  created_by: string;
  created_at: Date;
  archived_at: Date | null;
}

const COLUMNS = 'id, type_id, title, visibility, created_by, created_at, archived_at';
/** Documents Permission and it detrmine the Visibility and Grants of each doc */
export async function findDocument(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<DocumentRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<DocumentRow>(
    `SELECT ${COLUMNS} FROM document WHERE workspace_id = $ws AND id = $1`,
    [documentId],
  );
}

export interface NewDocument {
  id: string;
  typeId: string;
  title: string;
  visibility: DocumentVisibility;
  createdBy: string;
}

export async function createDocument(
  db: Queryable,
  workspaceId: string,
  document: NewDocument,
): Promise<DocumentRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<DocumentRow>(
    `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
     VALUES ($ws, $1, $2, $3, $4, $5)
     RETURNING ${COLUMNS}`,
    [document.id, document.typeId, document.title, document.visibility, document.createdBy],
  );
  return row as DocumentRow;
}

export interface DocumentListFilter {
  includeArchived: boolean;
  typeId?: string | null;
  collectionId?: string | null;
  createdFrom?: string | null;
  createdTo?: string | null;
  limit: number;
  offset: number;
}

export async function listDocuments(
  db: Queryable,
  workspaceId: string,
  memberId: string,
  roleIds: string[],
  filter: DocumentListFilter,
): Promise<DocumentRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<DocumentRow>(
    `SELECT ${COLUMNS.split(', ').map((column) => `d.${column}`).join(', ')}
       FROM document d
      WHERE d.workspace_id = $ws
        AND ($1::boolean OR d.archived_at IS NULL)
        AND ($2::uuid IS NULL OR d.type_id = $2)
        AND ($3::uuid IS NULL OR EXISTS (
              SELECT 1 FROM collection_document cd
               WHERE cd.workspace_id = d.workspace_id
                 AND cd.collection_id = $3
                 AND cd.document_id = d.id))
        AND ($4::timestamptz IS NULL OR d.created_at >= $4)
        AND ($5::timestamptz IS NULL OR d.created_at <= $5)
        AND (d.visibility = 'normal' OR EXISTS (
              SELECT 1 FROM document_grant g
               WHERE g.workspace_id = d.workspace_id
                 AND g.document_id = d.id
                 AND (g.member_id = $6 OR (g.role_id IS NOT NULL AND g.role_id = ANY($7::uuid[])))))
      ORDER BY d.created_at DESC
      LIMIT $8 OFFSET $9`,
    [
      filter.includeArchived,
      filter.typeId ?? null,
      filter.collectionId ?? null,
      filter.createdFrom ?? null,
      filter.createdTo ?? null,
      memberId,
      roleIds,
      filter.limit,
      filter.offset,
    ],
  );
}

export async function updateDocumentType(
  db: Queryable,
  workspaceId: string,
  documentId: string,
  typeId: string,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(`UPDATE document SET type_id = $1 WHERE workspace_id = $ws AND id = $2`, [
    typeId,
    documentId,
  ]);
}

export async function archiveDocument(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<DocumentRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<DocumentRow>(
    `UPDATE document
        SET archived_at = COALESCE(archived_at, now())
      WHERE workspace_id = $ws AND id = $1
      RETURNING ${COLUMNS}`,
    [documentId],
  );
}

export interface GrantRow {
  id: string;
  document_id: string;
  member_id: string | null;
  role_id: string | null;
  granted_at: Date;
}

export async function listGrantsForDocument(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<GrantRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<GrantRow>(
    `SELECT id, document_id, member_id, role_id, granted_at
       FROM document_grant
      WHERE workspace_id = $ws AND document_id = $1
      ORDER BY granted_at`,
    [documentId],
  );
}

export async function createGrant(
  db: Queryable,
  workspaceId: string,
  grant: { id: string; documentId: string; memberId: string | null; roleId: string | null },
): Promise<GrantRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<GrantRow>(
    `INSERT INTO document_grant (workspace_id, id, document_id, member_id, role_id)
     VALUES ($ws, $1, $2, $3, $4)
     RETURNING id, document_id, member_id, role_id, granted_at`,
    [grant.id, grant.documentId, grant.memberId, grant.roleId],
  );
  return row as GrantRow;
}
