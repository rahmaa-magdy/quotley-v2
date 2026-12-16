import { createPool } from '@quotely/db';
import type { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';

export async function database(app: FastifyInstance): Promise<void> {
  const pool: Pool = createPool(app.config.DATABASE_URL);

  app.decorate('db', pool);
  app.addHook('onClose', async () => {
    await pool.end();
  });
}
