import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../lib/errors.js';
import { recordRequest } from '../lib/metrics.js';
import type { AuthContext } from '../types/auth.js';

export const REQUEST_ID_HEADER = 'x-request-id';

/** manage the data of each request and add it into logs */
export function resolveRequestId(headerValue: string | string[] | undefined): string {
  const value = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (typeof value === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(value)) {
    return value;
  }
  return randomUUID();
}

export async function requestContext(app: FastifyInstance): Promise<void> {
  app.decorateRequest('auth', null);

  app.addHook('onRequest', async (request) => {
    request.auth = null;

    request.log = request.log.child({ request_id: request.id });
  });

  app.addHook('onResponse', async (request, reply) => {
    recordRequest(reply.statusCode);
    const auth = request.auth;
    const params = (request.params ?? {}) as Record<string, unknown>;
    request.log.info(
      {
        request_id: request.id,
        method: request.method,
        route: request.routeOptions?.url ?? request.url,
        status_code: reply.statusCode,
        duration_ms: Number(reply.elapsedTime.toFixed(1)),
        workspace_id: auth?.workspaceId ?? null,
        user_id: auth?.userId ?? null,
        document_id: typeof params.id === 'string' ? params.id : null,
        document_version_id: typeof params.versionId === 'string' ? params.versionId : null,
      },
      'request_completed',
    );
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header(REQUEST_ID_HEADER, request.id);
    return payload;
  });
}
export function requireAuth(request: FastifyRequest): AuthContext {
  if (!request.auth) {
    throw AppError.authRequired();
  }
  return request.auth;
}
export function requirePermission(request: FastifyRequest, actionCode: string): AuthContext {
  const auth = requireAuth(request);
  if (!auth.actionCodes.includes(actionCode)) {
    throw AppError.forbidden(`This action needs ${actionCode}.`);
  }
  return auth;
}

export function requireWorkspace(request: FastifyRequest): string {
  const auth = requireAuth(request);
  if (!auth.workspaceId) {
    throw AppError.badRequest('workspace_required', 'Name a workspace for this request.');
  }
  return auth.workspaceId;
}
