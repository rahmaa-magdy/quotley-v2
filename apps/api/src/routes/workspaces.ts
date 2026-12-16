import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { parseBody } from '../lib/validate.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { createRole } from '../repositories/roles.js';


/** add new roles and determine it's permissions */
const createRoleSchema = z.object({
  role_key: z
    .string()
    .trim()
    .min(1, 'is required')
    .max(64)
    .regex(/^[a-z][a-z0-9_]*$/, 'must be lowercase letters, digits and underscores'),
  name: z.string().trim().min(1, 'is required').max(120),
  action_codes: z.array(z.string()).default([]),
});

export async function workspaceRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/workspaces/:id/roles',
    { preHandler: [authenticate, workspaceContext] },
    async (request, reply) => {
      requirePermission(request, 'role.manage');
      const body = parseBody(createRoleSchema, request.body);

      try {
        const role = await createRole(app.db, request.auth?.workspaceId as string, {
          id: randomUUID(),
          roleKey: body.role_key,
          name: body.name,
          actionCodes: body.action_codes,
        });
        return reply.status(201).send(role);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw AppError.conflict('role_exists', `This workspace already has a role ${body.role_key}.`);
        }
        throw error;
      }
    },
  );
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}
