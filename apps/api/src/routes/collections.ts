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
  addDocumentToCollection,
  createCollection,
  findCollection,
  listCollectionDocuments,
  listCollections,
  moveCollection,
  verifyCollectionDocument,
} from '../repositories/collections.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { findDocument } from '../repositories/documents.js';
import { listVersions } from '../repositories/document-versions.js';

/** Collection Management Module ==> create, move, add, list, view, verify collections
 * and if i have new Revision it must pass the Verify phase again first
 */

const collectionSchema = z.object({
  collection_kind: z
    .string()
    .trim()
    .min(1, 'is required')
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores'),
  name: z.string().trim().min(1, 'is required').max(200),
  parent_id: z.string().uuid().nullish(),
  custom_category_key: z.string().trim().max(64).nullish(),
  reference_code: z.string().trim().max(120).nullish(),
});

const addDocumentSchema = z.object({
  document_id: z.string().uuid(),
  resolution_note: z.string().trim().max(1000).nullish(),
});

const moveSchema = z
  .object({
    parent_id: z.string().uuid().nullish(),
    name: z.string().trim().min(1).max(200).optional(),
    custom_category_key: z.string().trim().max(64).nullish(),
  })
  .strict();

const verifySchema = z.object({
  version_id: z.string().uuid().optional(),
  resolution_note: z.string().trim().max(1000).nullish(),
});

export async function collectionRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/collections',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'collection.manage');
      const body = parseBody(collectionSchema, request.body);
      const workspaceId = auth.workspaceId as string;

      if (body.parent_id) {
        const parent = await findCollection(app.db, workspaceId, body.parent_id);
        if (!parent) {
          throw AppError.badRequest('unknown_parent', 'That parent collection is not in this workspace.');
        }
      }

      const collection = await createCollection(app.db, workspaceId, {
        id: randomUUID(),
        parentId: body.parent_id ?? null,
        collectionKind: body.collection_kind,
        customCategoryKey: body.custom_category_key ?? null,
        referenceCode: body.reference_code ?? null,
        name: body.name,
        createdBy: auth.memberId as string,
      });

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId,
        eventKey: 'collection.created',
        targetType: 'collection',
        targetKey: { collection_id: collection.id },
        details: {
          parent_id: collection.parent_id,
          collection_kind: collection.collection_kind,
          custom_category_key: collection.custom_category_key,
        },
      });

      return reply.status(201).send(collection);
    },
  );

  app.patch(
    '/collections/:id',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'collection.manage');
      const body = parseBody(moveSchema, request.body);
      const workspaceId = auth.workspaceId as string;
      const collectionId = uuidParam(request);

      const existing = await findCollection(app.db, workspaceId, collectionId);
      if (!existing) {
        throw AppError.notFound('No such collection in this workspace.');
      }

      const result = await moveCollection(
        app.db,
        workspaceId,
        collectionId,
        body.parent_id ?? null,
      );
      if (!result.moved) {
        if (result.reason === 'unknown_parent') {
          throw AppError.badRequest(
            'unknown_parent',
            'That parent collection is not in this workspace.',
          );
        }
        throw AppError.badRequest(
          'collection_cycle',
          'A collection cannot be moved under itself or under one of its own descendants.',
        );
      }

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId,
        eventKey: 'collection.moved',
        targetType: 'collection',
        targetKey: { collection_id: collectionId },
        details: { from_parent_id: existing.parent_id, to_parent_id: body.parent_id ?? null },
      });

      return findCollection(app.db, workspaceId, collectionId);
    },
  );

  app.get(
    '/collections',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'document.view');
      return { collections: await listCollections(app.db, auth.workspaceId as string) };
    },
  );

  app.get(
    '/collections/:id',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'document.view');
      const workspaceId = auth.workspaceId as string;
      const collectionId = uuidParam(request);

      const collection = await findCollection(app.db, workspaceId, collectionId);
      if (!collection) {
        throw AppError.notFound('No such collection in this workspace.');
      }

      const documents = await listCollectionDocuments(app.db, workspaceId, collectionId);

      return {
        ...collection,
        documents: documents.map((document) => ({
          document_id: document.document_id,
          title: document.title,
          association_state: document.association_state,
          verified_version_id: document.verified_version_id,
          verified_revision_no: document.revision_no,
          verified_by: document.verified_by,
          added_at: document.added_at,
        })),
      };
    },
  );

  app.post(
    '/collections/:id/documents',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'collection.manage');
      const body = parseBody(addDocumentSchema, request.body);
      const workspaceId = auth.workspaceId as string;
      const collectionId = uuidParam(request);

      const collection = await findCollection(app.db, workspaceId, collectionId);
      if (!collection) {
        throw AppError.notFound('No such collection in this workspace.');
      }
      const document = await findDocument(app.db, workspaceId, body.document_id);
      if (!document) {
        throw AppError.notFound('No such document in this workspace.');
      }

      const added = await addDocumentToCollection(app.db, workspaceId, {
        collectionId,
        documentId: body.document_id,
        resolutionNote: body.resolution_note ?? null,
      });

      if (!added) {
        throw AppError.conflict('already_in_collection', 'That document is already in this collection.');
      }

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId,
        eventKey: 'collection.document_added',
        targetType: 'document',
        targetKey: { document_id: body.document_id },
        documentId: body.document_id,
        details: { collection_id: collectionId, association_state: added.association_state },
      });

      return reply.status(201).send(added);
    },
  );

 
  app.put(
    '/collections/:id/documents/:documentId/verify',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'document.publish');
      const body = parseBody(verifySchema, request.body ?? {});
      const workspaceId = auth.workspaceId as string;
      const collectionId = uuidParam(request);
      const documentId = uuidParam(request, 'documentId');

      const collection = await findCollection(app.db, workspaceId, collectionId);
      if (!collection) {
        throw AppError.notFound('No such collection in this workspace.');
      }

      const versions = await listVersions(app.db, workspaceId, documentId);
      const versionId = body.version_id ?? versions[0]?.id;
      if (!versionId) {
        throw AppError.notFound('That document has no versions to verify.');
      }
      if (!versions.some((version) => version.id === versionId)) {
        throw AppError.badRequest('unknown_version', 'That version does not belong to this document.');
      }

      const verified = await verifyCollectionDocument(app.db, workspaceId, {
        collectionId,
        documentId,
        versionId,
        verifiedBy: auth.memberId as string,
        resolutionNote: body.resolution_note ?? null,
      });

      if (!verified) {
        throw AppError.notFound('That document is not in this collection.');
      }

      await writeAuditEvent(app.db, workspaceId, {
        id: randomUUID(),
        actorKind: 'member',
        actorMemberId: auth.memberId,
        eventKey: 'collection.document_verified',
        targetType: 'document',
        targetKey: { document_id: documentId },
        documentId,
        versionId,
        details: { collection_id: collectionId, verified_version_id: versionId },
      });

      return verified;
    },
  );
}
