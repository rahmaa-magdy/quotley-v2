import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { uuidParam } from '../lib/params.js';
import { parseBody } from '../lib/validate.js';
import { authenticate } from '../plugins/authenticate.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import {
  createRuleRevision,
  findRule,
  findRun,
  listInputs,
  listRules,
  listRuns,
} from '../repositories/detection.js';
import { startDetectionRuns } from '../services/detection/run.js';
import { RULE_CONFIGS, validateRuleConfig } from '../services/detection/rules.js';

/**Detection Module ==> check the new rule, detect the problems, and run it to make sure it works
 */

const ruleSchema = z.object({
  rule_key: z
    .string()
    .trim()
    .min(1, 'is required')
    .max(120)
    .regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores'),
  issue_kind: z.enum(Object.keys(RULE_CONFIGS) as [string, ...string[]]),
  rule_config: z.record(z.unknown()),
});

const patchRuleSchema = z.object({
  issue_kind: z.enum(Object.keys(RULE_CONFIGS) as [string, ...string[]]).optional(),
  rule_config: z.record(z.unknown()).optional(),
});

const runSchema = z.object({
  rule_ids: z.array(z.string().uuid()).min(1, 'send at least one rule id'),
  collection_ids: z.array(z.string().uuid()).min(1, 'send at least one collection id'),
  document_ids: z.array(z.string().uuid()).optional(),
});

export async function detectionRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/detection-rules',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'detection.run');
      const body = parseBody(ruleSchema, request.body);

      const validated = validateRuleConfig(body.issue_kind, body.rule_config);
      if (!validated.ok) {
        throw new AppError('invalid_rule_config', validated.problems.join('; '), 400);
      }

      const rule = await createRuleRevision(app.db, auth.workspaceId as string, {
        id: randomUUID(),
        ruleKey: body.rule_key,
        issueKind: body.issue_kind,
        ruleConfig: validated.config as unknown as Record<string, unknown>,
      });

      return reply.status(201).send(rule);
    },
  );

  /** Changing a rule writes a new revision and the old one stays for past runs */
  app.patch(
    '/detection-rules/:id',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'detection.run');
      const workspaceId = auth.workspaceId as string;
      const ruleId = uuidParam(request);
      const body = parseBody(patchRuleSchema, request.body);

      const existing = await findRule(app.db, workspaceId, ruleId);
      if (!existing) {
        throw AppError.notFound('No such rule in this workspace.');
      }

      const issueKind = body.issue_kind ?? existing.issue_kind;
      const config = body.rule_config ?? existing.rule_config;
      const validated = validateRuleConfig(issueKind, config);
      if (!validated.ok) {
        throw new AppError('invalid_rule_config', validated.problems.join('; '), 400);
      }

      const rule = await createRuleRevision(app.db, workspaceId, {
        id: randomUUID(),
        ruleKey: existing.rule_key,
        issueKind,
        ruleConfig: validated.config as unknown as Record<string, unknown>,
      });

      return reply.status(201).send(rule);
    },
  );

  app.get(
    '/detection-rules',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'detection.run');
      return { rules: await listRules(app.db, auth.workspaceId as string) };
    },
  );

  /** A run freezes its inputs and evaluates the rule and writes its findings */
  app.post(
    '/detection-runs',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      const auth = requirePermission(request, 'detection.run');
      const body = parseBody(runSchema, request.body);

      const outcomes = await startDetectionRuns(
        { db: app.db },
        {
          workspaceId: auth.workspaceId as string,
          memberId: auth.memberId as string,
          ruleIds: body.rule_ids,
          collectionIds: body.collection_ids,
          documentIds: body.document_ids,
        },
      );

      for (const outcome of outcomes) {
        await writeAuditEvent(app.db, auth.workspaceId as string, {
          id: randomUUID(),
          actorKind: 'member',
          actorMemberId: auth.memberId as string,
          eventKey: 'detection.run_started',
          targetType: 'detection_run',
          targetKey: { run_id: outcome.run.id, rule_id: outcome.run.rule_id },
          details: {
            collection_id: outcome.run.collection_id,
            rule_key: outcome.ruleKey,
            findings: outcome.findings,
            inputs: outcome.inputs,
          },
        });
      }

      return reply.status(201).send({
        runs: outcomes.map((outcome) => ({
          id: outcome.run.id,
          rule_id: outcome.run.rule_id,
          rule_key: outcome.ruleKey,
          collection_id: outcome.run.collection_id,
          state: outcome.run.state,
          inputs: outcome.inputs,
          findings: outcome.findings,
        })),
      });
    },
  );

  app.get(
    '/detection-runs',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'detection.run');
      return { runs: await listRuns(app.db, auth.workspaceId as string) };
    },
  );

  app.get(
    '/detection-runs/:id',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'detection.run');
      const workspaceId = auth.workspaceId as string;
      const runId = uuidParam(request);

      const run = await findRun(app.db, workspaceId, runId);
      if (!run) {
        throw AppError.notFound('No such run in this workspace.');
      }

      const inputs = await listInputs(app.db, workspaceId, runId);
      return {
        ...run,
        inputs: inputs.map((input) => ({
          version_id: input.version_id,
          processing_run_id: input.processing_run_id,
          document_id: input.document_id,
        })),
      };
    },
  );
}
