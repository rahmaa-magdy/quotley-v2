import type { FastifyInstance } from 'fastify';
import { createS3Storage, ensureBucket, type ObjectStorage } from '../lib/storage.js';

/** The storage client, one per process. Tests can pass their own */
export async function storage(app: FastifyInstance, options: { storage?: ObjectStorage }): Promise<void> {
  if (options.storage) {
    app.decorate('storage', options.storage);
    return;
  }

  app.decorate('storage', createS3Storage(app.config));

  try {
    const { created } = await ensureBucket(app.config);
    if (created) {
      app.log.info({ bucket: app.config.STORAGE_BUCKET }, 'storage_bucket_created');
    }
  } catch (error) {
    app.log.warn({ err: error }, 'storage_bucket_check_failed');
  }
}
