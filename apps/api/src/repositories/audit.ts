import { WorkspaceScope, type Queryable } from '@quotely/db';

export interface AuditEventInput {
  id: string;
  actorKind: 'member' | 'system';
  actorMemberId: string | null;
  eventKey: string;
  targetType: string;
  targetKey: Record<string, unknown>;
  documentId?: string | null;
  versionId?: string | null;
  details?: Record<string, unknown> | null;
}

/**
get the dates of every process and determine who and when did what
 */
export async function writeAuditEvent(
  db: Queryable,
  workspaceId: string,
  event: AuditEventInput,
): Promise<void> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `INSERT INTO audit_event
       (workspace_id, id, actor_kind, actor_member_id, event_key, target_type, target_key,
        document_id, version_id, details)
     VALUES ($ws, $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb)`,
    [
      event.id,
      event.actorKind,
      event.actorMemberId,
      event.eventKey,
      event.targetType,
      JSON.stringify(event.targetKey),
      event.documentId ?? null,
      event.versionId ?? null,
      event.details ? JSON.stringify(event.details) : null,
    ],
  );
}

export interface AuditEventRow {
  id: string;
  actor_kind: string;
  actor_member_id: string | null;
  event_key: string;
  target_type: string;
  target_key: Record<string, unknown> | null;
  document_id: string | null;
  version_id: string | null;
  occurred_at: Date;
  details: Record<string, unknown> | null;
}

export interface AuditFilters {
  actorMemberId: string | null;
  eventKey: string | null;
  targetType: string | null;
  documentId: string | null;
  versionId: string | null;
  from: string | null;
  to: string | null;
}

const AUDIT_COLUMNS = `id, actor_kind, actor_member_id, event_key, target_type, target_key,
  document_id, version_id, occurred_at, details`;

export async function listAuditEvents(
  db: Queryable,
  workspaceId: string,
  filters: AuditFilters,
  limit: number,
  offset: number,
): Promise<AuditEventRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<AuditEventRow>(
    `SELECT ${AUDIT_COLUMNS}
       FROM audit_event
      WHERE workspace_id = $ws
        AND ($1::uuid IS NULL OR actor_member_id = $1)
        AND ($2::text IS NULL OR event_key = $2)
        AND ($3::text IS NULL OR target_type = $3)
        AND ($4::uuid IS NULL OR document_id = $4)
        AND ($5::uuid IS NULL OR version_id = $5)
        AND ($6::date IS NULL OR occurred_at >= $6::date)
        AND ($7::date IS NULL OR occurred_at < ($7::date + 1))
      ORDER BY occurred_at DESC, id
      LIMIT $8 OFFSET $9`,
    [
      filters.actorMemberId,
      filters.eventKey,
      filters.targetType,
      filters.documentId,
      filters.versionId,
      filters.from,
      filters.to,
      limit,
      offset,
    ],
  );
}

export async function listAuditEventsForExport(
  db: Queryable,
  workspaceId: string,
  filters: AuditFilters,
  max: number,
): Promise<AuditEventRow[]> {
  return listAuditEvents(db, workspaceId, filters, max, 0);
}
