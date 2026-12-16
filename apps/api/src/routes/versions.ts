import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { uuidParam } from '../lib/params.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { requireAuth } from '../plugins/request-context.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { findAnyVersion } from '../repositories/document-versions.js';
import { findControl } from '../repositories/version-control.js';
import {
  decideVersion,
  publishVersion,
  retireVersion,
  submitVersion,
} from '../services/versions.js';

const noteSchema = z.object({ note: z.string().trim().max(2000).nullish() }).strict();
const publishSchema = z
  .object({ effective_from: z.string().datetime({ offset: true }).nullish() })
  .strict();
const retireSchema = z
  .object({ reason: z.string().trim().min(1, 'a retirement needs a reason').max(2000) })
  .strict();

/**
 Document Version managment since it has new version till it's published,
 and we check the publisher that he has the permission to do that 
 */
async function requirePublisher(
  app: FastifyInstance,
  request: Parameters<typeof requirePermission>[0],
  action: string,
  versionId: string,
) {
  try {
    return requirePermission(request, 'document.publish');
  } catch (error) {
    const auth = requireAuth(request);
    if (auth.workspaceId) {
      await writeAuditEvent(app.db, auth.workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId,
        eventKey: 'version.publish_refused',
        targetType: 'document_version',
        targetKey: { version_id: versionId, action },
        details: { action, reason: 'missing document.publish' },
      });
    }
    throw error;
  }
}

export async function versionRoutes(app: FastifyInstance): Promise<void> {
  app.get('/versions/:id', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'document.view');
    const workspaceId = auth.workspaceId as string;
    const versionId = uuidParam(request);

    const version = await findAnyVersion(app.db, workspaceId, versionId);
    if (!version) throw AppError.notFound('No such version in this workspace.');
    const control = await findControl(app.db, workspaceId, versionId);

    return {
      version_id: version.id,
      document_id: version.document_id,
      revision_no: version.revision_no,
      lifecycle: control,
    };
  });

  app.post(
    '/versions/:id/submit',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const versionId = uuidParam(request);
      const auth = await requirePublisher(app, request, 'submit', versionId);
      const body = noteSchema.safeParse(request.body ?? {});
      if (!body.success) throw AppError.badRequest('validation_error', 'body is invalid');
      return submitVersion(
        { db: app.db },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          versionId: uuidParam(request),
          note: body.data.note ?? null,
        },
      );
    },
  );

  app.post(
    '/versions/:id/approve',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const versionId = uuidParam(request);
      const auth = await requirePublisher(app, request, 'approve', versionId);
      const body = noteSchema.safeParse(request.body ?? {});
      if (!body.success) throw AppError.badRequest('validation_error', 'body is invalid');
      return decideVersion(
        { db: app.db },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          versionId,
          decision: 'approved',
          note: body.data.note ?? null,
        },
      );
    },
  );

  app.post(
    '/versions/:id/reject',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const versionId = uuidParam(request);
      const auth = await requirePublisher(app, request, 'reject', versionId);
      const body = noteSchema.safeParse(request.body ?? {});
      if (!body.success) throw AppError.badRequest('validation_error', 'body is invalid');
      return decideVersion(
        { db: app.db },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          versionId,
          decision: 'rejected',
          note: body.data.note ?? null,
        },
      );
    },
  );

  app.patch(
    '/versions/:id/publish',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const versionId = uuidParam(request);
      const auth = await requirePublisher(app, request, 'publish', versionId);
      const parsed = publishSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw AppError.badRequest(
          'validation_error',
          'effective_from must be an ISO timestamp with an offset',
        );
      }
      const effectiveFrom = parsed.data.effective_from
        ? new Date(parsed.data.effective_from)
        : null;

      return publishVersion(
        { db: app.db },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          versionId,
          effectiveFrom,
        },
      );
    },
  );

  app.patch(
    '/versions/:id/retire',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const versionId = uuidParam(request);
      const auth = await requirePublisher(app, request, 'retire', versionId);
      const parsed = retireSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw AppError.badRequest('validation_error', 'a retirement needs a reason');
      }
      return retireVersion(
        { db: app.db },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          versionId,
          reason: parsed.data.reason,
        },
      );
    },
  );
}
