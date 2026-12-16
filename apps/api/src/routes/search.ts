import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { recordSearch } from '../lib/metrics.js';
import { runSearch } from '../services/search/search.js';


/**Smart Search ==> we only check the login, permision and validation
 * and the user can only see doc that he has permision for it so it as access control
 */
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');

const searchSchema = z
  .object({
    query: z.string().trim().min(1, 'is required').max(500),
    filters: z
      .object({
        collection_ids: z.array(z.string().uuid()).max(50).optional(),
        document_ids: z.array(z.string().uuid()).max(200).optional(),
        type_ids: z.array(z.string().uuid()).max(50).optional(),
        document_date_from: isoDate.optional(),
        document_date_to: isoDate.optional(),
      })
      .strict()
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export async function searchRoutes(app: FastifyInstance): Promise<void> {
  app.post('/search', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'search.run');
    const parsed = searchSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw AppError.badRequest(
        'validation_error',
        `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'is invalid'}`,
      );
    }
    const body = parsed.data;
    const filters = body.filters ?? {};

    const startedAt = process.hrtime.bigint();
    const outcome = await runSearch(
      { db: app.db, ai: app.ai, search: app.searchService },
      {
        workspaceId: auth.workspaceId as string,
        memberId: auth.memberId as string,
        roleIds: auth.roleIds,
        query: body.query,
        filters: {
          collectionIds: filters.collection_ids ?? null,
          documentIds: filters.document_ids ?? null,
          typeIds: filters.type_ids ?? null,
          documentDateFrom: filters.document_date_from ?? null,
          documentDateTo: filters.document_date_to ?? null,
        },
        limit: body.limit,
        offset: body.offset,
      },
    );

    recordSearch(Number(process.hrtime.bigint() - startedAt) / 1_000_000);

    return {
      query: body.query,
      total: outcome.total,
      limit: body.limit,
      offset: body.offset,
      results: outcome.results,
    };
  });
}
