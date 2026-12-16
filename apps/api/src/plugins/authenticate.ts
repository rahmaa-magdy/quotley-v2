import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../lib/errors.js';
import { isSessionLive } from '../repositories/sessions.js';

export async function authenticate(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw AppError.authRequired();
  }

  const token = header.slice('Bearer '.length).trim();

  let claims;
  try {
    claims = await request.server.tokens.verifyAccessToken(token);
  } catch {
    throw AppError.authRequired('Your session has expired. Sign in again.');
  }

  if (!(await isSessionLive(request.server.db, claims.sessionId))) {
    throw AppError.authRequired('Your session has ended. Sign in again.');
  }

  request.auth = {
    userId: claims.userId,
    sessionId: claims.sessionId,
    workspaceId: null,
    memberId: null,
    roles: [],
    roleIds: [],
    actionCodes: [],
  };
}
