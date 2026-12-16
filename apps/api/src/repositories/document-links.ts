import { WorkspaceScope, type Queryable } from '@quotely/db';

export interface DocumentLinkRow {
  from_document_id: string;
  to_document_id: string;
  link_kind: string;
  created_at: Date;
}
export async function createLink(
  db: Queryable,
  workspaceId: string,
  link: { fromDocumentId: string; toDocumentId: string; linkKind: string },
): Promise<DocumentLinkRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<DocumentLinkRow>(
    `INSERT INTO document_link (workspace_id, from_document_id, to_document_id, link_kind)
     VALUES ($ws, $1, $2, $3)
     ON CONFLICT (workspace_id, from_document_id, to_document_id, link_kind) DO NOTHING
     RETURNING from_document_id, to_document_id, link_kind, created_at`,
    [link.fromDocumentId, link.toDocumentId, link.linkKind],
  );
}

export async function listLinks(
  db: Queryable,
  workspaceId: string,
  documentId: string,
): Promise<DocumentLinkRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<DocumentLinkRow>(
    `SELECT from_document_id, to_document_id, link_kind, created_at
       FROM document_link
      WHERE workspace_id = $ws AND (from_document_id = $1 OR to_document_id = $1)
      ORDER BY created_at`,
    [documentId],
  );
}
