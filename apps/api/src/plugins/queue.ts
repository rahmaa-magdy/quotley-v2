import { PgBoss } from 'pg-boss';
import type { FastifyInstance } from 'fastify';

export const DOCUMENT_QUEUE = 'document.process';

/**
 get the queue ready not the actual OCR
 */
export async function queue(app: FastifyInstance): Promise<void> {
  const boss = new PgBoss({
    connectionString: app.config.DATABASE_URL,
    schema: app.config.PGBOSS_SCHEMA,
  });

  boss.on('error', (error: unknown) => {
    app.log.error({ err: error }, 'pgboss_error');
  });

  await boss.start();
  await boss.createQueue(DOCUMENT_QUEUE).catch(() => {
  });

  app.decorate('boss', boss);
  app.addHook('onClose', async () => {
    await boss.stop({ graceful: true, timeout: 30_000 });
  });
}
