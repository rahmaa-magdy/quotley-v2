import type { FastifyInstance } from 'fastify';
import { pingDatabase, queueSchemaPresent } from '../repositories/ops.js';

/**
 Health & Readiness Checks ==> to check the api and services is working
 */

interface CheckResult {
  ok: boolean;
  detail?: string;
}

async function check(name: string, run: () => Promise<CheckResult>): Promise<[string, CheckResult]> {
  try {
    return [name, await run()];
  } catch (error) {
    return [name, { ok: false, detail: error instanceof Error ? error.message : 'failed' }];
  }
}

async function probeHttp(url: string): Promise<CheckResult> {
  const response = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(2000) });
  return response.ok ? { ok: true } : { ok: false, detail: `answered ${response.status}` };
}

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async (request) => ({
    status: 'ok',
    service: 'quotely-api',
    uptime_seconds: Math.round(process.uptime()),
    request_id: request.id,
  }));

  app.get('/ready', async (request, reply) => {
    const schema = app.config.PGBOSS_SCHEMA;
    const entries = await Promise.all([
      check('postgres', async () => {
        await pingDatabase(app.db);
        return { ok: true };
      }),
      check('storage', async () => {
        await app.storage.exists('readiness-probe');
        return { ok: true };
      }),
      check('queue', async () =>
        (await queueSchemaPresent(app.db, schema))
          ? { ok: true }
          : { ok: false, detail: `schema ${schema} has no job table` },
      ),
      check('ai_service', async () =>
        app.config.AI_SERVICE_MODE === 'http'
          ? probeHttp(app.config.AI_SERVICE_URL)
          : { ok: true, detail: 'stub mode: no service to probe' },
      ),
      check('search_service', async () =>
        app.config.SEARCH_SERVICE_MODE === 'http'
          ? probeHttp(app.config.SEARCH_SERVICE_URL)
          : { ok: true, detail: 'stub mode: no service to probe' },
      ),
    ]);

    const checks = Object.fromEntries(entries);
    const ready = entries.every(([, result]) => result.ok);

    return reply.status(ready ? 200 : 503).send({
      status: ready ? 'ready' : 'not_ready',
      service: 'quotely-api',
      request_id: request.id,
      checks,
    });
  });
}
