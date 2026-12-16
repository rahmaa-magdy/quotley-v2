import { WorkspaceScope, type Queryable } from '@quotely/db';

/**
 review done 2 time, before search and after got an answer to check if the permission of the session 
 is still valid
 */

export interface SearchScopeFilters {
  collectionIds: string[] | null;
  documentIds: string[] | null;
  typeIds: string[] | null;
  documentDateFrom: string | null;
  documentDateTo: string | null;
}

export interface KeywordHit {
  anchor_id: string;
  score: number;
}

export interface AnchorRow {
  anchor_id: string;
  version_id: string;
  processing_run_id: string;
  document_id: string;
  document_title: string;
  locator_kind: string;
  page_no: number | null;
  sheet_name: string | null;
  cell_range: string | null;
  section_label: string | null;
  passage: string;
  text_byte_start: string | null;
  text_byte_length: number | null;
}

const VISIBILITY_PREDICATE = `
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
               AND (g.member_id = $1 OR (g.role_id IS NOT NULL AND g.role_id = ANY($2::uuid[])))
          )
        )`;

const VERSION_JOIN = `
       FROM version_control vc
       JOIN document_version v
         ON v.workspace_id = vc.workspace_id AND v.id = vc.version_id
       JOIN document d
         ON d.workspace_id = v.workspace_id AND d.id = v.document_id`;

export async function listSearchableVersionIds(
  db: Queryable,
  workspaceId: string,
  memberId: string,
  roleIds: string[],
  filters: SearchScopeFilters,
): Promise<string[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  const rows = await scope.select<{ version_id: string }>(
    `SELECT vc.version_id
       ${VERSION_JOIN}
      WHERE vc.workspace_id = $ws
        AND ${VISIBILITY_PREDICATE}
        AND ($3::uuid[] IS NULL OR EXISTS (
              SELECT 1 FROM collection_document cd
               WHERE cd.workspace_id = d.workspace_id
                 AND cd.document_id = d.id
                 AND cd.association_state <> 'rejected'
                 AND cd.collection_id = ANY($3::uuid[])))
        AND ($4::uuid[] IS NULL OR d.id = ANY($4::uuid[]))
        AND ($5::uuid[] IS NULL OR d.type_id = ANY($5::uuid[]))
        AND ($6::date IS NULL OR v.document_date >= $6::date)
        AND ($7::date IS NULL OR v.document_date <= $7::date)
      ORDER BY vc.version_id`,
    [
      memberId,
      roleIds,
      filters.collectionIds,
      filters.documentIds,
      filters.typeIds,
      filters.documentDateFrom,
      filters.documentDateTo,
    ],
  );
  return rows.map((row) => row.version_id);
}

export async function visibleVersionIdsAmong(
  db: Queryable,
  workspaceId: string,
  memberId: string,
  roleIds: string[],
  versionIds: string[],
): Promise<string[]> {
  if (versionIds.length === 0) return [];
  const scope = new WorkspaceScope(db, workspaceId);
  const rows = await scope.select<{ version_id: string }>(
    `SELECT vc.version_id
       ${VERSION_JOIN}
      WHERE vc.workspace_id = $ws
        AND vc.version_id = ANY($3::uuid[])
        AND ${VISIBILITY_PREDICATE}
      ORDER BY vc.version_id`,
    [memberId, roleIds, versionIds],
  );
  return rows.map((row) => row.version_id);
}

export async function keywordHits(
  db: Queryable,
  workspaceId: string,
  allowedVersionIds: string[],
  query: string,
  limit: number,
): Promise<KeywordHit[]> {
  if (allowedVersionIds.length === 0) return [];
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<KeywordHit>(
    `SELECT a.id AS anchor_id,
            ts_rank_cd(a.search_tsv, plainto_tsquery('english', $2))::float8 AS score
       FROM source_anchor a
       JOIN processing_run r
         ON r.workspace_id = a.workspace_id AND r.id = a.run_id
      WHERE a.workspace_id = $ws
        AND a.version_id = ANY($1::uuid[])
        AND r.published_at IS NOT NULL
        AND r.retired_at IS NULL
        AND a.search_tsv @@ plainto_tsquery('english', $2)
      ORDER BY score DESC, a.id
      LIMIT $3`,
    [allowedVersionIds, query, limit],
  );
}
export async function loadVisibleAnchors(
  db: Queryable,
  workspaceId: string,
  anchorIds: string[],
  allowedVersionIds: string[],
): Promise<AnchorRow[]> {
  if (anchorIds.length === 0 || allowedVersionIds.length === 0) return [];
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<AnchorRow>(
    `SELECT a.id AS anchor_id,
            a.version_id,
            a.run_id AS processing_run_id,
            v.document_id,
            d.title AS document_title,
            a.locator_kind,
            a.page_no,
            a.sheet_name,
            a.cell_range,
            a.section_label,
            a.passage,
            a.text_byte_start,
            a.text_byte_length
       FROM source_anchor a
       JOIN document_version v
         ON v.workspace_id = a.workspace_id AND v.id = a.version_id
       JOIN document d
         ON d.workspace_id = v.workspace_id AND d.id = v.document_id
      WHERE a.workspace_id = $ws
        AND a.id = ANY($1::uuid[])
        AND a.version_id = ANY($2::uuid[])
      ORDER BY a.version_id, a.chunk_no`,
    [anchorIds, allowedVersionIds],
  );
}
