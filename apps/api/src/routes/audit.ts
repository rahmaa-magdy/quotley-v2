import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { uuidParam } from '../lib/params.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { listAuditEvents, listAuditEventsForExport, type AuditEventRow } from '../repositories/audit.js';
import { resolveDocumentAccess } from '../services/access.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');

/** Audit History Module to check validation, filtering, formattimg and export and make doc with cvs format*/
const historySchema = z
  .object({
    actor_member_id: z.string().uuid().optional(),
    event_key: z.string().trim().max(120).optional(),
    target_type: z.string().trim().max(60).optional(),
    document_id: z.string().uuid().optional(),
    version_id: z.string().uuid().optional(),
    from: isoDate.optional(),
    to: isoDate.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const EXPORT_LIMIT = 5000;

function parseOrThrow(query: unknown) {
  const parsed = historySchema.safeParse(query ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw AppError.badRequest(
      'validation_error',
      `${issue?.path.join('.') || 'query'}: ${issue?.message ?? 'is invalid'}`,
    );
  }
  return parsed.data;
}

function toFilters(query: z.infer<typeof historySchema>) {
  return {
    actorMemberId: query.actor_member_id ?? null,
    eventKey: query.event_key ?? null,
    targetType: query.target_type ?? null,
    documentId: query.document_id ?? null,
    versionId: query.version_id ?? null,
    from: query.from ?? null,
    to: query.to ?? null,
  };
}

function toView(row: AuditEventRow) {
  return {
    id: row.id,
    actor_kind: row.actor_kind,
    actor_member_id: row.actor_member_id,
    event_key: row.event_key,
    target_type: row.target_type,
    target_key: row.target_key,
    document_id: row.document_id,
    version_id: row.version_id,
    occurred_at: row.occurred_at,
    details: row.details,
  };
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 we gt 3 endpoint here
 Workspace Scoping ==> eveyone has his own data only
 Authorization ==> not everyone can see the history
 Append-only Audit Trail
 */
export async function auditRoutes(app: FastifyInstance): Promise<void> {
  app.get('/audit-events', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'history.view');
    const query = parseOrThrow(request.query);
    const events = await listAuditEvents(
      app.db,
      auth.workspaceId as string,
      toFilters(query),
      query.limit,
      query.offset,
    );
    return {
      events: events.map(toView),
      limit: query.limit,
      offset: query.offset,
    };
  });

  app.get(
    '/audit-events/export',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'history.view');
      const query = parseOrThrow(request.query);
      const events = await listAuditEventsForExport(
        app.db,
        auth.workspaceId as string,
        toFilters(query),
        EXPORT_LIMIT,
      );

      const header = [
        'id',
        'occurred_at',
        'event_key',
        'actor_kind',
        'actor_member_id',
        'target_type',
        'target_key',
        'document_id',
        'version_id',
        'details',
      ].join(',');

      const lines = events.map((row) =>
        [
          row.id,
          row.occurred_at instanceof Date ? row.occurred_at.toISOString() : row.occurred_at,
          row.event_key,
          row.actor_kind,
          row.actor_member_id,
          row.target_type,
          row.target_key,
          row.document_id,
          row.version_id,
          row.details,
        ]
          .map(csvCell)
          .join(','),
      );

      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="audit-events.csv"')
        .send([header, ...lines].join('\n'));
    },
  );

  /** One document's history, which is the trail a reviewer actually asks for. */
  app.get(
    '/documents/:id/history',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'history.view');
      const query = parseOrThrow(request.query);
      const documentId = uuidParam(request);

      const access = await resolveDocumentAccess(app.db, auth, documentId);
      if (!access) throw AppError.notFound('No such document in this workspace.');
      if (!access.allowed) {
        throw AppError.forbidden('This document is restricted. Ask for a grant.');
      }

      const events = await listAuditEvents(
        app.db,
        auth.workspaceId as string,
        { ...toFilters(query), documentId },
        query.limit,
        query.offset,
      );

      return { document_id: documentId, events: events.map(toView) };
    },
  );
}
