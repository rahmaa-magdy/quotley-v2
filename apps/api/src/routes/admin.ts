import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { uuidParam } from '../lib/params.js';
import { parseBody } from '../lib/validate.js';
import { authenticate } from '../plugins/authenticate.js';
import { DOCUMENT_QUEUE } from '../plugins/queue.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { reviewCounts } from '../repositories/ops.js';
import {
  findWorkspaceRun,
  jobPendingForVersion,
  latestAttemptNo,
  listWorkspaceRuns,
} from '../repositories/processing-runs.js';
import { searchP95Seconds } from '../lib/metrics.js';

const listQuerySchema = z
  .object({
    state: z.enum(['ocr', 'extract', 'embed', 'organized', 'succeeded', 'failed']).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

const retrySchema = z.object({ reason: z.string().trim().max(1000).nullish() }).strict();

/**
i let admin see the processing run and if antthing fails, they can retry it
 */
export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/admin/processing-runs',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'workspace.manage');
      const parsed = listQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw AppError.badRequest('validation_error', 'state or limit is invalid');
      }
      const runs = await listWorkspaceRuns(
        app.db,
        auth.workspaceId as string,
        parsed.data.state ?? null,
        parsed.data.limit,
      );
      return { runs };
    },
  );

  app.post(
    '/admin/processing-runs/:id/retry',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'workspace.manage');
      const workspaceId = auth.workspaceId as string;
      const runId = uuidParam(request);
      const body = parseBody(retrySchema, request.body ?? {});

      const run = await findWorkspaceRun(app.db, workspaceId, runId);
      if (!run) throw AppError.notFound('No such processing run in this workspace.');
      const pending = await jobPendingForVersion(
        app.db,
        app.config.PGBOSS_SCHEMA,
        run.version_id,
      );
      if (pending) {
        throw AppError.conflict(
          'retry_in_flight',
          'A job for this version is already queued or running.',
        );
      }

      const newer = await latestAttemptNo(app.db, workspaceId, run.version_id);
      if (newer > run.attempt_no) {
        throw AppError.conflict(
          'run_superseded',
          'A later attempt exists for this version; retry that one instead.',
        );
      }
      if (run.state !== 'failed') {
        throw AppError.conflict(
          'run_not_failed',
          `Only a failed attempt is retried; this one is ${run.state}.`,
        );
      }

      const jobId = await app.boss.send(
        DOCUMENT_QUEUE,
        { workspace_id: workspaceId, document_id: run.document_id, version_id: run.version_id },
        { singletonKey: `${run.version_id}:retry`, retryLimit: 5, retryBackoff: true },
      );

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId as string,
        eventKey: 'processing.retry_requested',
        targetType: 'processing_run',
        targetKey: { run_id: run.id, version_id: run.version_id },
        documentId: run.document_id,
        versionId: run.version_id,
        details: { job_id: jobId, reason: body.reason ?? null, attempt_no: run.attempt_no },
      });

      return reply.status(202).send({
        run_id: run.id,
        document_id: run.document_id,
        version_id: run.version_id,
        job_id: jobId,
      });
    },
  );

  /**
  giving reports for everything every 7 days
   */
  app.get('/admin/review', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'workspace.manage');
    const workspaceId = auth.workspaceId as string;

    const counts = await reviewCounts(app.db, workspaceId);

    return {
      window: 'last 7 days',
      ...counts,
      search_p95_seconds: searchP95Seconds(),
    };
  });
}
