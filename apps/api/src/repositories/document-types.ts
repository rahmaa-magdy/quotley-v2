import { WorkspaceScope, type Queryable } from '@quotely/db';
import { stableUuid } from '../lib/ids.js';


/**get the doc types and manage profiles and if a type doesn't have profile
 it will automatically create one 
 */
export interface DocumentTypeRow {
  id: string;
  type_key: string;
  name: string;
}

export interface TypeProfileRow {
  id: string;
  type_id: string;
  revision_no: number;
  field_schema: unknown;
  created_at: Date;
}

export async function listDocumentTypes(db: Queryable, workspaceId: string): Promise<DocumentTypeRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<DocumentTypeRow>(
    `SELECT id, type_key, name FROM document_type WHERE workspace_id = $ws ORDER BY name`,
  );
}

export async function findDocumentType(
  db: Queryable,
  workspaceId: string,
  typeId: string,
): Promise<DocumentTypeRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<DocumentTypeRow>(
    `SELECT id, type_key, name FROM document_type WHERE workspace_id = $ws AND id = $1`,
    [typeId],
  );
}

export async function createDocumentType(
  db: Queryable,
  workspaceId: string,
  type: { id: string; typeKey: string; name: string },
): Promise<DocumentTypeRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<DocumentTypeRow>(
    `INSERT INTO document_type (workspace_id, id, type_key, name)
     VALUES ($ws, $1, $2, $3)
     RETURNING id, type_key, name`,
    [type.id, type.typeKey, type.name],
  );
  return row as DocumentTypeRow;
}

export async function listTypeProfiles(
  db: Queryable,
  workspaceId: string,
  typeId: string,
): Promise<TypeProfileRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<TypeProfileRow>(
    `SELECT id, type_id, revision_no, field_schema, created_at
       FROM type_profile
      WHERE workspace_id = $ws AND type_id = $1
      ORDER BY revision_no DESC`,
    [typeId],
  );
}

export async function findTypeProfile(
  db: Queryable,
  workspaceId: string,
  typeId: string,
  revisionNo: number,
): Promise<TypeProfileRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<TypeProfileRow>(
    `SELECT id, type_id, revision_no, field_schema, created_at
       FROM type_profile
      WHERE workspace_id = $ws AND type_id = $1 AND revision_no = $2`,
    [typeId, revisionNo],
  );
}

export async function createTypeProfile(
  db: Queryable,
  workspaceId: string,
  profile: { id: string; typeId: string; fieldSchema: unknown },
): Promise<TypeProfileRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<TypeProfileRow>(
    `INSERT INTO type_profile (workspace_id, id, type_id, revision_no, field_schema)
     SELECT $ws, $1, $2, COALESCE(MAX(revision_no), 0) + 1, $3::jsonb
       FROM type_profile
      WHERE workspace_id = $ws AND type_id = $2
     RETURNING id, type_id, revision_no, field_schema, created_at`,
    [profile.id, profile.typeId, JSON.stringify(profile.fieldSchema)],
  );
  return row as TypeProfileRow;
}

export async function findOrCreateTypeByKey(
  db: Queryable,
  workspaceId: string,
  typeKey: string,
): Promise<DocumentTypeRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  const existing = await scope.one<DocumentTypeRow>(
    `SELECT id, type_key, name FROM document_type WHERE workspace_id = $ws AND type_key = $1`,
    [typeKey],
  );
  if (existing) return existing;

  const name = typeKey.charAt(0).toUpperCase() + typeKey.slice(1).replace(/_/g, ' ');
  const created = await scope.one<DocumentTypeRow>(
    `INSERT INTO document_type (workspace_id, id, type_key, name)
     VALUES ($ws, $1, $2, $3)
     ON CONFLICT (workspace_id, type_key) DO UPDATE SET name = document_type.name
     RETURNING id, type_key, name`,
    [stableUuid(`${workspaceId}:type:${typeKey}`), typeKey, name],
  );

  if (!created) {
    throw new Error(`could not create document type ${typeKey}`);
  }

  await scope.execute(
    `INSERT INTO type_profile (workspace_id, id, type_id, revision_no, field_schema)
     VALUES ($ws, $1, $2, 1, '{"fields":[]}'::jsonb)
     ON CONFLICT (workspace_id, type_id, revision_no) DO NOTHING`,
    [stableUuid(`${workspaceId}:profile:${typeKey}:1`), created.id],
  );

  return created;
}
