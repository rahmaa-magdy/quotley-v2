import { WorkspaceScope, type Queryable } from '@quotely/db';
import type { CollectionDocumentAssociationState } from '@quotely/db';

export interface CollectionRow {
  id: string;
  parent_id: string | null;
  collection_kind: string;
  custom_category_key: string | null;
  reference_code: string | null;
  name: string;
  created_by: string;
  created_at: Date;
}

const COLUMNS =
  'id, parent_id, collection_kind, custom_category_key, reference_code, name, created_by, created_at';

export async function createCollection(
  db: Queryable,
  workspaceId: string,
  collection: {
    id: string;
    parentId: string | null;
    collectionKind: string;
    customCategoryKey: string | null;
    referenceCode: string | null;
    name: string;
    createdBy: string;
  },
): Promise<CollectionRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<CollectionRow>(
    `INSERT INTO collection
       (workspace_id, id, parent_id, collection_kind, custom_category_key, reference_code, name, created_by)
     VALUES ($ws, $1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLUMNS}`,
    [
      collection.id,
      collection.parentId,
      collection.collectionKind,
      collection.customCategoryKey,
      collection.referenceCode,
      collection.name,
      collection.createdBy,
    ],
  );
  return row as CollectionRow;
}

export async function findCollection(
  db: Queryable,
  workspaceId: string,
  collectionId: string,
): Promise<CollectionRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<CollectionRow>(
    `SELECT ${COLUMNS} FROM collection WHERE workspace_id = $ws AND id = $1`,
    [collectionId],
  );
}

export async function listCollections(db: Queryable, workspaceId: string): Promise<CollectionRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<CollectionRow>(
    `SELECT ${COLUMNS} FROM collection WHERE workspace_id = $ws ORDER BY name`,
  );
}

export interface CollectionDocumentRow {
  document_id: string;
  association_state: CollectionDocumentAssociationState;
  verified_version_id: string | null;
  verified_by: string | null;
  resolution_note: string | null;
  added_at: Date;
  title: string;
  revision_no: number | null;
  latest_version_id: string | null;
}

export async function listCollectionDocuments(
  db: Queryable,
  workspaceId: string,
  collectionId: string,
): Promise<CollectionDocumentRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<CollectionDocumentRow>(
    `SELECT cd.document_id,
            cd.association_state,
            cd.verified_version_id,
            cd.verified_by,
            cd.resolution_note,
            cd.added_at,
            d.title,
            v.revision_no,
            (SELECT MAX(id::text) FROM document_version WHERE workspace_id = cd.workspace_id AND document_id = cd.document_id) AS latest_version_id
       FROM collection_document cd
       JOIN document d ON d.workspace_id = cd.workspace_id AND d.id = cd.document_id
       LEFT JOIN document_version v ON v.workspace_id = cd.workspace_id AND v.id = cd.verified_version_id
      WHERE cd.workspace_id = $ws AND cd.collection_id = $1
      ORDER BY cd.added_at`,
    [collectionId],
  );
}

export async function addDocumentToCollection(
  db: Queryable,
  workspaceId: string,
  input: { collectionId: string; documentId: string; resolutionNote: string | null },
): Promise<CollectionDocumentRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<CollectionDocumentRow>(
    `INSERT INTO collection_document
       (workspace_id, collection_id, document_id, association_state, resolution_note)
     VALUES ($ws, $1, $2, 'proposed', $3)
     ON CONFLICT (workspace_id, collection_id, document_id) DO NOTHING
     RETURNING document_id, association_state, verified_version_id, verified_by, resolution_note, added_at`,
    [input.collectionId, input.documentId, input.resolutionNote],
  );
}

export async function verifyCollectionDocument(
  db: Queryable,
  workspaceId: string,
  input: {
    collectionId: string;
    documentId: string;
    versionId: string;
    verifiedBy: string;
    resolutionNote: string | null;
  },
): Promise<{ document_id: string; association_state: CollectionDocumentAssociationState; verified_version_id: string } | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one(
    `UPDATE collection_document
        SET association_state = 'confirmed',
            verified_version_id = $3,
            verified_by = $4,
            resolution_note = COALESCE($5, resolution_note)
      WHERE workspace_id = $ws AND collection_id = $1 AND document_id = $2
      RETURNING document_id, association_state, verified_version_id`,
    [input.collectionId, input.documentId, input.versionId, input.verifiedBy, input.resolutionNote],
  );
}

export async function moveCollection(
  db: Queryable,
  workspaceId: string,
  collectionId: string,
  parentId: string | null,
): Promise<{ moved: boolean; reason?: 'cycle' | 'unknown_parent' }> {
  const scope = new WorkspaceScope(db, workspaceId);

  if (parentId) {
    const parent = await scope.one<{ id: string }>(
      `SELECT id FROM collection WHERE workspace_id = $ws AND id = $1`,
      [parentId],
    );
    if (!parent) return { moved: false, reason: 'unknown_parent' };

    const inside = await scope.one<{ id: string }>(
      `WITH RECURSIVE subtree AS (
         SELECT id FROM collection WHERE workspace_id = $ws AND id = $1
         UNION ALL
         SELECT c.id FROM collection c
           JOIN subtree s ON c.parent_id = s.id
          WHERE c.workspace_id = $ws
       )
       SELECT id FROM subtree WHERE id = $2`,
      [collectionId, parentId],
    );
    if (inside) return { moved: false, reason: 'cycle' };
  }

  await scope.execute(
    `UPDATE collection SET parent_id = $2 WHERE workspace_id = $ws AND id = $1`,
    [collectionId, parentId],
  );
  return { moved: true };
}
