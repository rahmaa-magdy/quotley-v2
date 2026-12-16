import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { parseBody } from '../lib/validate.js';
import { uuidParam } from '../lib/params.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import {
  createDocumentType,
  createTypeProfile,
  findDocumentType,
  findTypeProfile,
  listDocumentTypes,
  listTypeProfiles,
} from '../repositories/document-types.js';

/** Document Types Module ==> it save the old Revision by num and if it has new
  one it will be create type profile for it
 */
const typeSchema = z.object({
  type_key: z
    .string()
    .trim()
    .min(1, 'is required')
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores'),
  name: z.string().trim().min(1, 'is required').max(120),
});

const profileSchema = z.object({
  field_schema: z.record(z.unknown()),
});

export async function documentTypeRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/document-types',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'type.manage');
      const body = parseBody(typeSchema, request.body);

      try {
        const created = await createDocumentType(app.db, auth.workspaceId as string, {
          id: randomUUID(),
          typeKey: body.type_key,
          name: body.name,
        });
        return reply.status(201).send(created);
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw AppError.conflict('type_exists', `This workspace already has a type ${body.type_key}.`);
        }
        throw error;
      }
    },
  );

  app.get(
    '/document-types',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'document.view');
      const types = await listDocumentTypes(app.db, auth.workspaceId as string);
      return { document_types: types };
    },
  );

  /** A new profile is a new revision and the old one stays readable by its number. */
  app.post(
    '/document-types/:id/profiles',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'type.manage');
      const body = parseBody(profileSchema, request.body);
      const workspaceId = auth.workspaceId as string;
      const typeId = uuidParam(request);

      const type = await findDocumentType(app.db, workspaceId, typeId);
      if (!type) {
        throw AppError.notFound('No such document type in this workspace.');
      }

      const profile = await createTypeProfile(app.db, workspaceId, {
        id: randomUUID(),
        typeId,
        fieldSchema: body.field_schema,
      });

      return reply.status(201).send({
        id: profile.id,
        type_id: profile.type_id,
        revision_no: profile.revision_no,
        field_schema: profile.field_schema,
        created_at: profile.created_at,
      });
    },
  );

  app.get(
    '/document-types/:id/profiles',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'document.view');
      const workspaceId = auth.workspaceId as string;
      const typeId = uuidParam(request);
      const revision = (request.query as { revision_no?: string }).revision_no;

      const type = await findDocumentType(app.db, workspaceId, typeId);
      if (!type) {
        throw AppError.notFound('No such document type in this workspace.');
      }

      if (revision !== undefined) {
        const revisionNo = Number.parseInt(revision, 10);
        if (!Number.isInteger(revisionNo)) {
          throw AppError.badRequest('validation_error', 'revision_no: must be a whole number');
        }
        const profile = await findTypeProfile(app.db, workspaceId, typeId, revisionNo);
        if (!profile) {
          throw AppError.notFound('No such revision for this document type.');
        }
        return { type_id: typeId, profiles: [profile] };
      }

      return { type_id: typeId, profiles: await listTypeProfiles(app.db, workspaceId, typeId) };
    },
  );
}
