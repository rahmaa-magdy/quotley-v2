import { WorkspaceScope, type Queryable } from '@quotely/db';

export interface SourceAnchorRow {
  id: string;
  version_id: string;
  run_id: string;
  chunk_no: number;
  locator_kind: string;
  page_no: number | null;
  sheet_name: string | null;
  cell_range: string | null;
  section_label: string | null;
  passage: string;
  qdrant_point_id: string | null;
  text_byte_start: string | null;
  text_byte_length: number | null;
}
/** Source Anchors ==> part of extracted text with an address of the original source
 to make the ai get the answer and prove it
 */

export interface NewAnchor {
  id: string;
  versionId: string;
  runId: string;
  chunkNo: number;
  locatorKind: 'page' | 'sheet' | 'section';
  pageNo: number | null;
  sheetName: string | null;
  cellRange: string | null;
  sectionLabel: string | null;
  passage: string;
  qdrantPointId: string | null;
  textByteStart: number;
  textByteLength: number;
}
export async function deleteForVersion(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `DELETE FROM extracted_field f
      WHERE f.workspace_id = $ws
        AND f.version_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM claim_citation c
           WHERE c.workspace_id = f.workspace_id AND c.anchor_id = f.anchor_id)
        AND NOT EXISTS (
          SELECT 1 FROM finding_evidence e
           WHERE e.workspace_id = f.workspace_id AND e.extracted_field_id = f.id)`,
    [versionId],
  );
  await scope.execute(
    `DELETE FROM source_anchor a
      WHERE a.workspace_id = $ws
        AND a.version_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM claim_citation c
           WHERE c.workspace_id = a.workspace_id AND c.anchor_id = a.id)
        AND NOT EXISTS (
          SELECT 1 FROM finding_evidence e
           WHERE e.workspace_id = a.workspace_id AND e.anchor_id = a.id)`,
    [versionId],
  );
}

export async function insertAnchors(
  db: Queryable,
  workspaceId: string,
  anchors: NewAnchor[],
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  for (const anchor of anchors) {
    await scope.execute(
      `INSERT INTO source_anchor
         (workspace_id, id, version_id, run_id, chunk_no, locator_kind, page_no, sheet_name,
          cell_range, section_label, passage, qdrant_point_id, text_byte_start, text_byte_length)
       VALUES ($ws, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        anchor.id,
        anchor.versionId,
        anchor.runId,
        anchor.chunkNo,
        anchor.locatorKind,
        anchor.pageNo,
        anchor.sheetName,
        anchor.cellRange,
        anchor.sectionLabel,
        anchor.passage,
        anchor.qdrantPointId,
        anchor.textByteStart,
        anchor.textByteLength,
      ],
    );
  }
}

export async function listForVersion(
  db: Queryable,
  workspaceId: string,
  versionId: string,
): Promise<SourceAnchorRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<SourceAnchorRow>(
    `SELECT id, version_id, run_id, chunk_no, locator_kind, page_no, sheet_name, cell_range,
            section_label, passage, qdrant_point_id, text_byte_start, text_byte_length
       FROM source_anchor
      WHERE workspace_id = $ws AND version_id = $1
      ORDER BY chunk_no`,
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
    `SELECT count(*)::text AS count FROM source_anchor WHERE workspace_id = $ws AND version_id = $1`,
    [versionId],
  );
  return Number.parseInt(row?.count ?? '0', 10);
}
