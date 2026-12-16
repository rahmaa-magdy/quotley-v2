import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../lib/errors.js';
import { findActiveMembership, listActionCodes, listMemberRoles } from '../repositories/memberships.js';
import { isUuid } from '../lib/params.js';
import { requireAuth } from './request-context.js';

export const WORKSPACE_HEADER = 'x-workspace-id';

/**
 * check which workspace this request is about and the membership is active and its permissions
 */
export function readWorkspaceId(request: FastifyRequest): string | undefined {
  const header = request.headers[WORKSPACE_HEADER];
  if (typeof header === 'string' && header.length > 0) {
    return header;
  }
  const params = request.params as Record<string, unknown> | undefined;
  if (params && typeof params.workspaceId === 'string') {
    return params.workspaceId;
  }
  if (request.routeOptions.url?.startsWith('/workspaces/:id') && typeof params?.id === 'string') {
    return params.id;
  }
  return undefined;
}

export async function workspaceContext(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const auth = requireAuth(request);

  const workspaceId = readWorkspaceId(request);
  if (workspaceId && !isUuid(workspaceId)) {
    throw AppError.badRequest('validation_error', `workspace id: must be a uuid`);
  }
  if (!workspaceId) {
    throw AppError.badRequest(
      'workspace_required',
      `Name a workspace: send ${WORKSPACE_HEADER} or put it in the path.`,
    );
  }

  const membership = await findActiveMembership(request.server.db, workspaceId, auth.userId);
  if (!membership) {
    throw AppError.forbidden('You are not an active member of this workspace.');
  }

  const [roles, actionCodes] = await Promise.all([
    listMemberRoles(request.server.db, workspaceId, membership.memberId),
    listActionCodes(request.server.db, workspaceId, membership.memberId),
  ]);

  request.auth = {
    ...auth,
    workspaceId,
    memberId: membership.memberId,
    roles: roles.roleKeys,
    roleIds: roles.roleIds,
    actionCodes,
  };
}
