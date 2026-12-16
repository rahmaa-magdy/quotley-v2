import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { parseBody } from '../lib/validate.js';
import { uuidParam } from '../lib/params.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { findRole, replaceRolePermissions } from '../repositories/roles.js';

const permissionsSchema = z.object({
  action_codes: z.array(z.string()).max(64),
});

export async function roleRoutes(app: FastifyInstance): Promise<void> {
  /**
   Role Permissions Management ==>  manage the permission of the roles not the members
   */
  app.put(
    '/roles/:id/permissions',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'role.manage');
      const body = parseBody(permissionsSchema, request.body);
      const workspaceId = request.auth?.workspaceId as string;
      const roleId = uuidParam(request);

      const role = await findRole(app.db, workspaceId, roleId);
      if (!role) {
        throw AppError.notFound('No such role in this workspace.');
      }

      try {
        const actionCodes = await replaceRolePermissions(app.db, workspaceId, roleId, body.action_codes);
        return { role_id: roleId, role_key: role.role_key, action_codes: actionCodes };
      } catch (error) {
        if (isCheckViolation(error)) {
          throw AppError.badRequest(
            'unknown_action_code',
            'One of those action codes is not one of the sixteen.',
          );
        }
        throw error;
      }
    },
  );
}

function isCheckViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23514'
  );
}
