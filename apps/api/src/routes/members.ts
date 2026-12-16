import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../lib/errors.js';
import { withTransaction } from '../lib/transaction.js';
import { parseBody } from '../lib/validate.js';
import { uuidParam } from '../lib/params.js';
import { authenticate } from '../plugins/authenticate.js';
import { requirePermission } from '../plugins/request-context.js';
import { workspaceContext } from '../plugins/workspace-context.js';
import { writeAuditEvent } from '../repositories/audit.js';
import { findMembership, listActionCodes, listMemberRoles, setMemberStatus } from '../repositories/memberships.js';
import { findRole, setMemberRoles } from '../repositories/roles.js';


/** managing the membership and the roles with the statue of each member
 and check if he active, suspend*/ 
const rolesSchema = z.object({
  role_ids: z.array(z.string().uuid()).max(32),
});

const statusSchema = z.object({
  status: z.enum(['suspended', 'deactivated']),
});

export async function memberRoutes(app: FastifyInstance): Promise<void> {
  app.put(
    '/members/:id/roles',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      requirePermission(request, 'role.manage');
      const body = parseBody(rolesSchema, request.body);
      const workspaceId = request.auth?.workspaceId as string;
      const memberId = uuidParam(request);

      const member = await findMembership(app.db, workspaceId, memberId);
      if (!member) {
        throw AppError.notFound('No such member in this workspace.');
      }

      for (const roleId of body.role_ids) {
        const role = await findRole(app.db, workspaceId, roleId);
        if (!role) {
          throw AppError.badRequest('unknown_role', `Role ${roleId} is not a role in this workspace.`);
        }
      }

      const roleIds = await setMemberRoles(app.db, workspaceId, memberId, body.role_ids);
      const [roles, actionCodes] = await Promise.all([
        listMemberRoles(app.db, workspaceId, memberId),
        listActionCodes(app.db, workspaceId, memberId),
      ]);

      return {
        member_id: memberId,
        role_ids: roleIds,
        roles: roles.roleKeys,
        action_codes: actionCodes,
      };
    },
  );

  /**
  There is no delete and the membership row stays in history
   */
  app.patch(
    '/members/:id',
    { preHandler: [authenticate, workspaceContext] },
    async (request) => {
      const auth = requirePermission(request, 'member.manage');
      const body = parseBody(statusSchema, request.body);
      const workspaceId = auth.workspaceId as string;
      const memberId = uuidParam(request);

      const member = await findMembership(app.db, workspaceId, memberId);
      if (!member) {
        throw AppError.notFound('No such member in this workspace.');
      }

      if (memberId === auth.memberId && body.status !== 'deactivated') {
        throw AppError.badRequest(
          'cannot_suspend_self',
          'You cannot suspend your own membership.',
        );
      }

      const updated = await withTransaction(app.db, async (db) => {
        const row = await setMemberStatus(db, workspaceId, memberId, body.status);
        if (!row) {
          throw AppError.notFound('No such member in this workspace.');
        }

        await writeAuditEvent(db, workspaceId, {
          id: randomUUID(),
          actorKind: 'member',
          actorMemberId: auth.memberId,
          eventKey: 'membership.status_changed',
          targetType: 'membership',
          targetKey: { member_id: memberId },
          details: { from: member.status, to: row.status },
        });

        return row;
      });

      return { member_id: updated.id, status: updated.status };
    },
  );
}
