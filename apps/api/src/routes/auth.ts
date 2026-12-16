import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseBody } from '../lib/validate.js';
import * as authService from '../services/auth.js';


/**Authentication that will be responsible of ==> login, Refresh and access tokens, logout*/
const registerSchema = z.object({
  email: z.string().trim().email('must be an email address'),
  password: z.string().min(8, 'must be at least 8 characters').max(200),
  display_name: z.string().trim().min(1, 'is required').max(120),
});

const loginSchema = z.object({
  email: z.string().trim().email('must be an email address'),
  password: z.string().min(1, 'is required').max(200),
});

const refreshSchema = z.object({
  refresh_token: z.string().min(1, 'is required'),
});

function metaOf(request: FastifyRequest): authService.RequestMeta {
  const userAgent = request.headers['user-agent'];
  return {
    userAgent: typeof userAgent === 'string' ? userAgent : null,
    ipAddress: request.ip,
  };
} 

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post('/auth/register', async (request, reply) => {
    const body = parseBody(registerSchema, request.body);
    const user = await authService.register(app.db, {
      email: body.email,
      password: body.password,
      displayName: body.display_name,
    });
    return reply.status(201).send(user);
  });

  app.post('/auth/login', async (request, reply) => {
    const body = parseBody(loginSchema, request.body);
    const pair = await authService.login(app.db, app.tokens, body, metaOf(request));
    return reply.status(200).send(pair);
  });

  app.post('/auth/refresh', async (request, reply) => {
    const body = parseBody(refreshSchema, request.body);
    const pair = await authService.refresh(app.db, app.tokens, body.refresh_token, metaOf(request));
    return reply.status(200).send(pair);
  });

  app.post('/auth/logout', async (request, reply) => {
    const body = parseBody(refreshSchema, request.body);
    await authService.logout(app.db, body.refresh_token);
    return reply.status(204).send();
  });
}
