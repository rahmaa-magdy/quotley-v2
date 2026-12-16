import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { uuidParam } from '../lib/params.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { askQuestion } from '../services/outputs/generate.js';
import { generateOutput } from '../services/outputs/generation.js';
import { listSavedOutputs, openOutput } from '../services/outputs/read.js';
import { saveOutputAsDocument } from '../services/outputs/save.js';


/** AI Output Generation & Retrieval ==> to ask question, make reports and comparision
 *and the generated doc starts as draft not published one */ 
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');

const askSchema = z
  .object({
    question: z.string().trim().min(3, 'is required').max(2000),
    output_kind: z.string().trim().min(1).max(60).default('answer'),
    template_key: z.string().trim().max(120).nullish(),
    title: z.string().trim().max(200).nullish(),
    collection_ids: z.array(z.string().uuid()).max(20).optional(),
    document_ids: z.array(z.string().uuid()).max(50).optional(),
  })
  .strict();

const generationSchema = z
  .object({
    output_kind: z.enum(['report', 'comparison', 'timeline']),
    template_key: z.string().trim().max(60).nullish(),
    prompt: z.string().trim().max(2000).nullish(),
    title: z.string().trim().max(200).nullish(),
    collection_ids: z.array(z.string().uuid()).max(20).optional(),
    document_ids: z.array(z.string().uuid()).max(50).optional(),
    type_ids: z.array(z.string().uuid()).max(20).optional(),
    document_date_from: isoDate.optional(),
    document_date_to: isoDate.optional(),
  })
  .strict();

const listSchema = z
  .object({
    requested_by: z.string().uuid().optional(),
    output_kind: z.string().trim().max(60).optional(),
    created_from: isoDate.optional(),
    created_to: isoDate.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const saveSchema = z
  .object({
    document_id: z.string().uuid().nullish(),
    type_id: z.string().uuid().nullish(),
    title: z.string().trim().max(200).nullish(),
  })
  .strict();

export async function outputRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/retrieval/questions',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'output.generate');
      const parsed = askSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw AppError.badRequest(
          'validation_error',
          `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'is invalid'}`,
        );
      }
      const body = parsed.data;

      const view = await askQuestion(
        { db: app.db, ai: app.ai, search: app.searchService },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          roleIds: auth.roleIds,
          question: body.question,
          outputKind: body.output_kind,
          templateKey: body.template_key ?? null,
          title: body.title ?? null,
          collectionIds: body.collection_ids ?? null,
          documentIds: body.document_ids ?? null,
        },
      );

      return reply.status(201).send(view);
    },
  );

  app.post('/generation', { preHandler: [authenticate, workspaceContext] }, async (request, reply) => {
    const auth = requirePermission(request, 'output.generate');
    const parsed = generationSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw AppError.badRequest(
        'validation_error',
        `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'is invalid'}`,
      );
    }
    const body = parsed.data;

    const view = await generateOutput(
      { db: app.db, ai: app.ai, search: app.searchService },
      {
        workspaceId: auth.workspaceId as string,
        memberId: auth.memberId as string,
        roleIds: auth.roleIds,
        outputKind: body.output_kind,
        templateKey: body.template_key ?? null,
        question: body.prompt ?? null,
        title: body.title ?? null,
        scope: {
          collectionIds: body.collection_ids ?? null,
          documentIds: body.document_ids ?? null,
          typeIds: body.type_ids ?? null,
          documentDateFrom: body.document_date_from ?? null,
          documentDateTo: body.document_date_to ?? null,
        },
      },
    );

    return reply.status(201).send(view);
  });

  app.get('/outputs', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'output.generate');
    const parsed = listSchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw AppError.badRequest(
        'validation_error',
        `${issue?.path.join('.') || 'query'}: ${issue?.message ?? 'is invalid'}`,
      );
    }
    const query = parsed.data;

    const outputs = await listSavedOutputs(app.db, {
      workspaceId: auth.workspaceId as string,
      memberId: auth.memberId as string,
      roleIds: auth.roleIds,
      requestedBy: query.requested_by ?? null,
      outputKind: query.output_kind ?? null,
      createdFrom: query.created_from ?? null,
      createdTo: query.created_to ?? null,
      limit: query.limit,
      offset: query.offset,
    });

    return { outputs, limit: query.limit, offset: query.offset };
  });

  app.get('/outputs/:id', { preHandler: [authenticate, workspaceContext] }, async (request) => {
    const auth = requirePermission(request, 'output.generate');
    return openOutput(app.db, {
      workspaceId: auth.workspaceId as string,
      memberId: auth.memberId as string,
      roleIds: auth.roleIds,
      outputId: uuidParam(request),
    });
  });

  const saveHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const auth = requirePermission(request, 'output.generate');
      const parsed = saveSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw AppError.badRequest(
          'validation_error',
          `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'is invalid'}`,
        );
      }
      const body = parsed.data;

      const saved = await saveOutputAsDocument(
        { db: app.db, storage: app.storage },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          roleIds: auth.roleIds,
          outputId: uuidParam(request),
          documentId: body.document_id ?? null,
          typeId: body.type_id ?? null,
          title: body.title ?? null,
        },
      );

      return reply.status(201).send(saved);
  };

  app.post('/outputs/:id/save-as-document', { preHandler: [authenticate, workspaceContext] }, saveHandler);
  app.post('/outputs/:id/save', { preHandler: [authenticate, workspaceContext] }, saveHandler);
}
