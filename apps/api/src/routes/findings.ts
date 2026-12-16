import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { randomUUID } from 'node:crypto';
import { uuidParam } from '../lib/params.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { parseBody } from '../lib/validate.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import {
  assignFinding,
  dismissFinding,
  findFinding,
  listEvidence,
  listFindings,
  resolveFinding,
} from '../repositories/detection.js';
import { findMembership } from '../repositories/memberships.js';
import { findAnyVersion } from '../repositories/document-versions.js';

/** Findings Management Module ==> to see the prblems detection system got and check if it solved or not
  and it has: the run id, review state, severity, assigned to , doc id, limmit and offset
  and every problem is here with her Evidence
 */
const listQuerySchema = z.object({
  run_id: z.string().uuid().optional(),
  review_state: z.enum(['open', 'acknowledged', 'resolved', 'dismissed']).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  assigned_to: z.string().uuid().optional(),
  document_id: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const assignSchema = z.object({
  assigned_to: z.string().uuid().nullish(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD').nullish(),
});

const resolveSchema = z.object({
  resolution_version_id: z.string().uuid('is required'),
  resolution_note: z.string().trim().max(2000).nullish(),
});

const dismissSchema = z.object({
  reason: z.string().trim().min(1, 'a dismissal needs a reason').max(2000),
});

export async function findingRoutes(app: FastifyInstance): Promise<void> {
  app.get('/findings', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'document.view');
    const parsed = listQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw AppError.badRequest(
        'validation_error',
        `${issue?.path.join('.') || 'query'}: ${issue?.message ?? 'is invalid'}`,
      );
    }
    const query = parsed.data;
    const workspaceId = auth.workspaceId as string;

    const findings = await listFindings(app.db, workspaceId, {
      runId: query.run_id ?? null,
      reviewState: query.review_state ?? null,
      severity: query.severity ?? null,
      assignedTo: query.assigned_to ?? null,
      documentId: query.document_id ?? null,
      memberId: auth.memberId as string,
      roleIds: auth.roleIds,
      limit: query.limit,
      offset: query.offset,
    });

    const evidence = await listEvidence(
      app.db,
      workspaceId,
      findings.map((finding) => finding.id),
    );

    return {
      findings: findings.map((finding) => ({
        ...finding,
        evidence: evidence.filter((row) => row.finding_id === finding.id),
      })),
      limit: query.limit,
      offset: query.offset,
    };
  });

  /** acknowledgement */
  app.patch('/findings/:id', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'detection.run');
    const workspaceId = auth.workspaceId as string;
    const findingId = uuidParam(request);
    const body = parseBody(assignSchema, request.body ?? {});

    const existing = await findFinding(app.db, workspaceId, findingId);
    if (!existing) {
      throw AppError.notFound('No such finding in this workspace.');
    }

    if (body.assigned_to) {
      const member = await findMembership(app.db, workspaceId, body.assigned_to);
      if (!member) {
        throw AppError.badRequest('unknown_member', 'That member is not in this workspace.');
      }
    }

    const updated = await assignFinding(app.db, workspaceId, findingId, {
      assignedTo: body.assigned_to ?? null,
      dueDate: body.due_date ?? null,
    });

    await writeAuditEvent(app.db, workspaceId, {
      id: randomUUID(),
      actorKind: 'member',
      actorMemberId: auth.memberId as string,
      eventKey: 'finding.assigned',
      targetType: 'finding',
      targetKey: { finding_id: findingId },
      details: { assigned_to: body.assigned_to ?? null, due_date: body.due_date ?? null },
    });

    return updated;
  });

  app.post(
    '/findings/:id/resolve',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'finding.close');
      const workspaceId = auth.workspaceId as string;
      const findingId = uuidParam(request);
      const body = parseBody(resolveSchema, request.body ?? {});

      const existing = await findFinding(app.db, workspaceId, findingId);
      if (!existing) {
        throw AppError.notFound('No such finding in this workspace.');
      }

      const version = await findAnyVersion(app.db, workspaceId, body.resolution_version_id);
      if (!version) {
        throw AppError.badRequest(
          'unknown_resolution_version',
          'resolution_version_id must be a version in this workspace.',
        );
      }

      const resolved = await resolveFinding(app.db, workspaceId, findingId, {
        versionId: body.resolution_version_id,
        note: body.resolution_note ?? null,
        reviewedBy: auth.memberId as string,
      });

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId as string,
        eventKey: 'finding.resolved',
        targetType: 'finding',
        targetKey: { finding_id: findingId },
        versionId: body.resolution_version_id,
        details: { note: body.resolution_note ?? null },
      });

      return resolved;
    },
  );

  /** dismissed finding is not a resolved one */
  app.post(
    '/findings/:id/dismiss',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'finding.close');
      const workspaceId = auth.workspaceId as string;
      const findingId = uuidParam(request);
      const body = parseBody(dismissSchema, request.body ?? {});

      const existing = await findFinding(app.db, workspaceId, findingId);
      if (!existing) {
        throw AppError.notFound('No such finding in this workspace.');
      }

      const dismissed = await dismissFinding(app.db, workspaceId, findingId, {
        reason: body.reason,
        reviewedBy: auth.memberId as string,
      });

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId as string,
        eventKey: 'finding.dismissed',
        targetType: 'finding',
        targetKey: { finding_id: findingId },
        details: { reason: body.reason },
      });

      return dismissed;
    },
  );
}
