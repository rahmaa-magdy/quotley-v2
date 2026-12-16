import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { parseBody } from '../lib/validate.js';
import { uuidParam } from '../lib/params.js';
import { authenticate } from '../plugins/authenticate.js';
import { requireAuth, requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { resolveDocumentAccess } from '../services/access.js';
import { archiveDocument, uploadDocument } from '../services/documents.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { createGrant } from '../repositories/documents.js';
import { findDocument, listDocuments } from '../repositories/documents.js';
import { createLink, listLinks } from '../repositories/document-links.js';
import { findVersion, listVersions } from '../repositories/document-versions.js';
import { signDownload, verifyDownload } from '../lib/download-token.js';
import { listControls } from '../repositories/version-control.js';
import { latestStatesForDocument, listRuns } from '../repositories/processing-runs.js';
import { findMembership } from '../repositories/memberships.js';
import { findRole } from '../repositories/roles.js';
import { withTransaction } from '../lib/transaction.js';


/** Document Management Module ==> grantSchema to check the role and member id 
 and check the linkSchema and uploadFieldsSchema to check the doc uplad feilds
 */
const grantSchema = z
  .object({
    member_id: z.string().uuid().optional(),
    role_id: z.string().uuid().optional(),
  })
  .refine((body) => Boolean(body.member_id) !== Boolean(body.role_id), {
    message: 'send exactly one of member_id or role_id',
  });

const listQuerySchema = z.object({
  type_id: z.string().uuid().optional(),
  collection_id: z.string().uuid().optional(),
  status: z.enum(['active', 'archived', 'all']).default('active'),
  created_from: z.string().datetime().optional(),
  created_to: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const linkSchema = z.object({
  to_document_id: z.string().uuid(),
  link_kind: z
    .string()
    .trim()
    .min(1, 'is required')
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores'),
});

const uploadFieldsSchema = z.object({
  type_id: z.string().uuid('must be a document type id').optional(),
  title: z.string().trim().max(300).optional(),
  visibility: z.enum(['normal', 'restricted']).optional(),
  document_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD').optional(),
  collection_id: z.string().uuid().optional(),
});

interface UploadedFile {
  buffer: Buffer;
  filename: string;
  declaredMediaType: string | null;
}

async function readMultipart(request: FastifyRequest): Promise<{
  file: UploadedFile;
  fields: Record<string, string>;
}> {
  const fields: Record<string, string> = {};
  let file: UploadedFile | undefined;

  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file') {
          throw AppError.badRequest('unexpected_file_part', 'Send the document as the part named "file".');
        }
        const buffer = await part.toBuffer();
        file = { buffer, filename: part.filename, declaredMediaType: part.mimetype ?? null };
      } else if (typeof part.value === 'string') {
        fields[part.fieldname] = part.value;
      }
    }
  } catch (error) {
    if ((error as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
      throw new AppError(
        'file_too_large',
        `The file is larger than the ${request.server.config.STORAGE_MAX_UPLOAD_BYTES} byte limit.`,
        413,
      );
    }
    throw error;
  }

  if (!file) {
    throw AppError.badRequest('file_required', 'Send the document as the part named "file".');
  }

  return { file, fields };
}

export async function documentRoutes(app: FastifyInstance): Promise<void> {
  /** Upload: multipart, validated before anything is written */
  app.post(
    '/workspaces/:id/documents',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'document.upload');
      const { file, fields } = await readMultipart(request);
      const parsed = uploadFieldsSchema.safeParse(fields);

      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw AppError.badRequest(
          'validation_error',
          `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'is invalid'}`,
        );
      }

      const result = await uploadDocument(
        {
          db: app.db,
          storage: app.storage,
          boss: app.boss,
          maxBytes: app.config.STORAGE_MAX_UPLOAD_BYTES,
        },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          file,
          typeId: parsed.data.type_id ?? null,
          title: parsed.data.title ?? null,
          visibility: parsed.data.visibility,
          documentDate: parsed.data.document_date ?? null,
          collectionId: parsed.data.collection_id ?? null,
        },
      );

      return reply
        .status(202)
        .header('location', `/documents/${result.document_id}`)
        .send(result);
    },
  );

  /** The document list, permission-filtered in the query itself */
  app.get(
    '/documents',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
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

      const documents = await listDocuments(
        app.db,
        auth.workspaceId as string,
        auth.memberId as string,
        auth.roleIds,
        {
          includeArchived: query.status !== 'active',
          typeId: query.type_id ?? null,
          collectionId: query.collection_id ?? null,
          createdFrom: query.created_from ?? null,
          createdTo: query.created_to ?? null,
          limit: query.limit,
          offset: query.offset,
        },
      );

      const filtered = documents.filter((document) =>
        query.status === 'archived' ? document.archived_at !== null : true,
      );

      return {
        documents: filtered.map((document) => ({
          id: document.id,
          type_id: document.type_id,
          title: document.title,
          visibility: document.visibility,
          created_at: document.created_at,
          archived_at: document.archived_at,
        })),
        limit: query.limit,
        offset: query.offset,
      };
    },
  );

  /** One document through the access resolver */
  app.get(
    '/documents/:id',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'document.view');
      const auth = requireAuth(request);
      const documentId = uuidParam(request);

      const access = await resolveDocumentAccess(app.db, auth, documentId);
      if (!access) {
        throw AppError.notFound('No such document in this workspace.');
      }
      if (!access.allowed) {
        throw AppError.forbidden('This document is restricted. Ask for a grant.');
      }

      const workspaceId = auth.workspaceId as string;
      const versions = await listVersions(app.db, workspaceId, documentId);
      const states = await latestStatesForDocument(app.db, workspaceId, documentId);
      const stateFor = (versionId: string) => states.find((state) => state.version_id === versionId);

      return {
        id: access.document.id,
        type_id: access.document.type_id,
        title: access.document.title,
        visibility: access.document.visibility,
        created_at: access.document.created_at,
        archived_at: access.document.archived_at,
        access_reason: access.reason,
        versions: versions.map((version) => ({
          id: version.id,
          revision_no: version.revision_no,
          filename: version.filename,
          media_type: version.media_type,
          byte_size: Number(version.byte_size),
          sha256: version.sha256.toString('hex'),
            created_at: version.created_at,

          processing: stateFor(version.id)
            ? {
                state: stateFor(version.id)?.state,
                error_text: stateFor(version.id)?.error_text,
                attempt_no: stateFor(version.id)?.attempt_no,
                pipeline_key: stateFor(version.id)?.pipeline_key,
                published_at: stateFor(version.id)?.published_at,
              }
            : null,
        })),
      };
    },
  );

  /** every version of one document and newest first */
  app.get(
    '/documents/:id/versions',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'document.view');
      const auth = requireAuth(request);
      const documentId = uuidParam(request);

      const access = await resolveDocumentAccess(app.db, auth, documentId);
      if (!access) {
        throw AppError.notFound('No such document in this workspace.');
      }
      if (!access.allowed) {
        throw AppError.forbidden('This document is restricted. Ask for a grant.');
      }

      const versions = await listVersions(app.db, auth.workspaceId as string, documentId);
      const controls = await listControls(app.db, auth.workspaceId as string, documentId);
      const controlByVersion = new Map(controls.map((control) => [control.version_id, control]));
      return {
        document_id: documentId,
        versions: versions.map((version) => ({
          lifecycle: controlByVersion.get(version.id) ?? null,
          id: version.id,
          revision_no: version.revision_no,
          origin: version.origin,
          file_ref: version.file_ref,
          filename: version.filename,
          media_type: version.media_type,
          byte_size: Number(version.byte_size),
          sha256: version.sha256.toString('hex'),
          document_date: version.document_date,
          created_at: version.created_at,
        })),
      };
    },
  );

  app.get(
    '/documents/:id/versions/:versionId/download',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'document.view');
      const auth = requireAuth(request);
      const workspaceId = auth.workspaceId as string;
      const documentId = uuidParam(request);
      const versionId = uuidParam(request, 'versionId');

      const access = await resolveDocumentAccess(app.db, auth, documentId);
      if (!access) throw AppError.notFound('No such document in this workspace.');
      if (!access.allowed) throw AppError.forbidden('This document is restricted. Ask for a grant.');

      const version = await findVersion(app.db, workspaceId, documentId, versionId);
      if (!version) throw AppError.notFound('No such version for this document.');

      const expiresAt = Date.now() + app.config.DOWNLOAD_URL_TTL_SECONDS * 1000;
      const token = signDownload(app.config.JWT_SECRET, {
        workspaceId,
        documentId,
        versionId,
        expiresAt,
      });

      return {
        url: `/documents/${documentId}/versions/${versionId}/content?token=${encodeURIComponent(token)}`,
        expires_at: new Date(expiresAt).toISOString(),
        expires_in_seconds: app.config.DOWNLOAD_URL_TTL_SECONDS,
      };
    },
  );

  /** The bytes behind a signed link. The link is the credential; it expires. */
  app.get('/documents/:id/versions/:versionId/content', async (request, reply) => {
    const token = (request.query as { token?: string } | undefined)?.token ?? '';
    const claim = verifyDownload(app.config.JWT_SECRET, token);
    if (!claim) {
      throw AppError.forbidden('This download link is invalid or has expired.');
    }

    const version = await findVersion(app.db, claim.workspaceId, claim.documentId, claim.versionId);
    if (!version) throw AppError.notFound('No such version.');

    const bytes = await app.storage.get(version.file_ref);
    return reply
      .header('content-type', version.media_type)
      .header('content-disposition', `attachment; filename="${version.filename.replace(/"/g, '')}"`)
      .header('cache-control', 'private, max-age=0, no-store')
      .send(bytes);
  });

  /** Every attempt at one version in order andwith its own state and error */
  app.get(
    '/documents/:id/versions/:versionId/runs',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'document.view');
      const auth = requireAuth(request);
      const workspaceId = auth.workspaceId as string;
      const documentId = uuidParam(request);
      const versionId = uuidParam(request, 'versionId');

      const access = await resolveDocumentAccess(app.db, auth, documentId);
      if (!access) {
        throw AppError.notFound('No such document in this workspace.');
      }
      if (!access.allowed) {
        throw AppError.forbidden('This document is restricted. Ask for a grant.');
      }

      const versions = await listVersions(app.db, workspaceId, documentId);
      if (!versions.some((version) => version.id === versionId)) {
        throw AppError.notFound('No such version for this document.');
      }

      return {
        document_id: documentId,
        version_id: versionId,
        runs: await listRuns(app.db, workspaceId, versionId),
      };
    },
  );

  /** archive and never delete */
  app.patch(
    '/documents/:id/archive',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'document.archive');
      const documentId = uuidParam(request);

      const archived = await archiveDocument(
        { db: app.db },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          documentId,
        },
      );

      return { id: archived.id, archived_at: archived.archived_at };
    },
  );

  /** grants for a restricted document=> to one member or one role */
  app.post(
    '/documents/:id/grants',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'document.grant');
      const body = parseBody(grantSchema, request.body);
      const workspaceId = auth.workspaceId as string;
      const documentId = uuidParam(request);

      const document = await findDocument(app.db, workspaceId, documentId);
      if (!document) {
        throw AppError.notFound('No such document in this workspace.');
      }

      if (body.member_id) {
        const member = await findMembership(app.db, workspaceId, body.member_id);
        if (!member) {
          throw AppError.badRequest('unknown_member', 'That member is not in this workspace.');
        }
      }
      if (body.role_id) {
        const role = await findRole(app.db, workspaceId, body.role_id);
        if (!role) {
          throw AppError.badRequest('unknown_role', 'That role is not in this workspace.');
        }
      }

      const grant = await withTransaction(app.db, async (db) => {
        const created = await createGrant(db, workspaceId, {
          id: randomUUID(),
          documentId,
          memberId: body.member_id ?? null,
          roleId: body.role_id ?? null,
        });

        await writeAuditEvent(db, workspaceId, {
          id: randomUUID(),
          actorKind: 'member',
          actorMemberId: auth.memberId,
          eventKey: 'document.grant_created',
          targetType: 'document',
          targetKey: { document_id: documentId },
          documentId,
          details: {
            grant_id: created.id,
            member_id: created.member_id,
            role_id: created.role_id,
          },
        });

        return created;
      });

      return reply.status(201).send({
        id: grant.id,
        document_id: grant.document_id,
        member_id: grant.member_id,
        role_id: grant.role_id,
        granted_at: grant.granted_at,
      });
    },
  );

  /** A directed link between two documents*/
  app.post(
    '/documents/:id/links',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'collection.manage');
      const body = parseBody(linkSchema, request.body);
      const workspaceId = auth.workspaceId as string;
      const documentId = uuidParam(request);

      const from = await findDocument(app.db, workspaceId, documentId);
      const to = await findDocument(app.db, workspaceId, body.to_document_id);
      if (!from || !to) {
        throw AppError.notFound('Both documents have to be in this workspace.');
      }
      if (documentId === body.to_document_id) {
        throw AppError.badRequest('self_link', 'A document cannot link to itself.');
      }

      const link = await createLink(app.db, workspaceId, {
        fromDocumentId: documentId,
        toDocumentId: body.to_document_id,
        linkKind: body.link_kind,
      });

      if (!link) {
        throw AppError.conflict('link_exists', 'That link already exists.');
      }

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId,
        eventKey: 'document.link_created',
        targetType: 'document_link',
        targetKey: {
          from_document_id: documentId,
          to_document_id: body.to_document_id,
          link_kind: body.link_kind,
        },
        documentId,
        details: { to_document_id: body.to_document_id, link_kind: body.link_kind },
      });

      return reply.status(201).send(link);
    },
  );

  app.get(
    '/documents/:id/links',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'document.view');
      const auth = requireAuth(request);
      const documentId = uuidParam(request);

      const access = await resolveDocumentAccess(app.db, auth, documentId);
      if (!access) {
        throw AppError.notFound('No such document in this workspace.');
      }
      if (!access.allowed) {
        throw AppError.forbidden('This document is restricted. Ask for a grant.');
      }

      return {
        document_id: documentId,
        links: await listLinks(app.db, auth.workspaceId as string, documentId),
      };
    },
  );
}
