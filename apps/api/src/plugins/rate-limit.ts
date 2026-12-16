import type { FastifyInstance } from 'fastify';

/**
 limited request the client can make to prevent random guessing
 */

interface Window {
  count: number;
  resetAt: number;
}

export async function rateLimit(app: FastifyInstance): Promise<void> {
  if (!app.config.RATE_LIMIT_ENABLED) return;

  const windows = new Map<string, Window>();
  const windowMs = app.config.RATE_LIMIT_WINDOW_SECONDS * 1000;

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '/';
    const isAuth = path.startsWith('/auth/');
    const limit = isAuth ? app.config.RATE_LIMIT_AUTH_MAX : app.config.RATE_LIMIT_MAX;
    const key = `${isAuth ? 'auth' : 'general'}:${request.ip}`;
    const now = Date.now();

    let window = windows.get(key);
    if (!window || window.resetAt <= now) {
      window = { count: 0, resetAt: now + windowMs };
      windows.set(key, window);
    }
    window.count += 1;

    if (windows.size > 10_000) {
      for (const [entry, value] of windows) {
        if (value.resetAt <= now) windows.delete(entry);
      }
    }

    if (window.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((window.resetAt - now) / 1000));
      reply
        .header('retry-after', String(retryAfter))
        .status(429)
        .send({
          code: 'rate_limited',
          message: `Too many requests. Try again in ${retryAfter} seconds.`,
          request_id: request.id,
        });
      return reply;
    }
  });
}
