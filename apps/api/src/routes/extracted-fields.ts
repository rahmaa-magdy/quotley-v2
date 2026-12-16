import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { uuidParam } from '../lib/params.js';
import { parseBody } from '../lib/validate.js';
import { authenticate } from '../plugins/authenticate.js';
import { requireAuth, requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { resolveDocumentAccess } from '../services/access.js';
import { correctField, findField, listEffectiveFields } from '../repositories/extracted-fields.js';
import { listVersions } from '../repositories/document-versions.js';


/*8Extracted Fields Module ==> has two endpoint:
manually recorrect feild that ai got 
and show feild from a version of a doc
*/
const correctionSchema = z
  .object({
    value_text: z.string().max(4000).nullish(),
    value_number: z.number().nullish(),
    value_date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
      .nullish(),
    value_boolean: z.boolean().nullish(),
  })
  .refine(
    (body) =>
      body.value_text !== undefined ||
      body.value_number !== undefined ||
      body.value_date !== undefined ||
      body.value_boolean !== undefined,
    { message: 'send at least one of value_text, value_number, value_date, value_boolean' },
  );

export async function extractedFieldRoutes(app: FastifyInstance): Promise<void> {
 
  app.patch(
    '/extracted-fields/:id/correct',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'field.correct');
      const workspaceId = auth.workspaceId as string;
      const fieldId = uuidParam(request);
      const body = parseBody(correctionSchema, request.body);

      const field = await findField(app.db, workspaceId, fieldId);
      if (!field) {
        throw AppError.notFound('No such extracted field in this workspace.');
      }

      //we need access rule applies because correction means reading doc
      const access = await resolveDocumentAccess(app.db, auth, field.document_id);
      if (!access || !access.allowed) {
        throw AppError.forbidden('This document is restricted. Ask for a grant.');
      }

      const corrected = await correctField(app.db, workspaceId, fieldId, {
        valueText: body.value_text ?? null,
        valueNumber: body.value_number ?? null,
        valueDate: body.value_date ?? null,
        valueBoolean: body.value_boolean ?? null,
        reviewedBy: auth.memberId as string,
      });

      if (!corrected) {
        throw AppError.notFound('No such extracted field in this workspace.');
      }

      return corrected;
    },
  );

  app.get(
    '/documents/:id/fields',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'document.view');
      const auth = requireAuth(request);
      const workspaceId = auth.workspaceId as string;
      const documentId = uuidParam(request);
      const versionId = (request.query as { version_id?: string }).version_id;

      const access = await resolveDocumentAccess(app.db, auth, documentId);
      if (!access) {
        throw AppError.notFound('No such document in this workspace.');
      }
      if (!access.allowed) {
        throw AppError.forbidden('This document is restricted. Ask for a grant.');
      }

      const versions = await listVersions(app.db, workspaceId, documentId);
      const targetVersionId = versionId ?? versions[0]?.id;
      if (!targetVersionId) {
        return { document_id: documentId, version_id: null, fields: [] };
      }
      if (!versions.some((version) => version.id === targetVersionId)) {
        throw AppError.badRequest('unknown_version', 'That version does not belong to this document.');
      }

      const fields = await listEffectiveFields(app.db, workspaceId, targetVersionId);
      return { document_id: documentId, version_id: targetVersionId, fields };
    },
  );
}
