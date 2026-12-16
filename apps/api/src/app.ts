import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import type { AppConfig } from './config.js';
import type { ObjectStorage } from './lib/storage.js';
import type { SearchServiceClient } from './services/search/types.js';
import type { AiServiceClient } from './services/ai/types.js';
import { TokenService } from './lib/tokens.js';
import { loggerOptions } from './lib/logger.js';
import { ai } from './plugins/ai.js';
import { database } from './plugins/database.js';
import { registerErrorHandlers } from './plugins/error-handler.js';
import { queue } from './plugins/queue.js';
import { REQUEST_ID_HEADER, requestContext, resolveRequestId } from './plugins/request-context.js';
import { storage } from './plugins/storage.js';
import { rateLimit } from './plugins/rate-limit.js';
import pino from 'pino';
import { search } from './plugins/search.js';
import { startDocumentWorker } from './workers/document-worker.js';
import { authRoutes } from './routes/auth.js';
import { collectionRoutes } from './routes/collections.js';
import { documentRoutes } from './routes/documents.js';
import { detectionRoutes } from './routes/detection.js';
import { documentTypeRoutes } from './routes/document-types.js';
import { extractedFieldRoutes } from './routes/extracted-fields.js';
import { findingRoutes } from './routes/findings.js';
import { adminRoutes } from './routes/admin.js';
import { auditRoutes } from './routes/audit.js';
import { metricRoutes } from './routes/metrics.js';
import { outputRoutes } from './routes/outputs.js';
import { searchRoutes } from './routes/search.js';
import { versionRoutes } from './routes/versions.js';
import { healthRoutes } from './routes/health.js';
import { meRoutes } from './routes/me.js';
import { memberRoutes } from './routes/members.js';
import { roleRoutes } from './routes/roles.js';
import { workspaceRoutes } from './routes/workspaces.js';

export interface BuildAppOptions {
  config: AppConfig;
  logger?: boolean;
  queue?: boolean;
  storage?: ObjectStorage;
  search?: SearchServiceClient;
  ai?: AiServiceClient;
  loggerStream?: { write(chunk: string): void };
}

export async function buildApp({
  config,
  logger = true,
  queue: startQueue = true,
  storage: storageImpl,
  search: searchImpl,
  ai: aiImpl,
  loggerStream,
}: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    genReqId: (request) => resolveRequestId(request.headers[REQUEST_ID_HEADER]),
    ...(logger
      ? loggerStream
        ? {
            loggerInstance: pino(
              { ...loggerOptions(config.LOG_LEVEL) },
              loggerStream as pino.DestinationStream,
            ) as unknown as FastifyBaseLogger,
          }
        : { logger: loggerOptions(config.LOG_LEVEL) }
      : { logger: false }),
    trustProxy: true,
    bodyLimit: config.STORAGE_MAX_UPLOAD_BYTES + 1_048_576,
  });

  app.decorate('config', config);
  const routeTable: { method: string; url: string }[] = [];
  app.decorate('routeTable', routeTable);
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      routeTable.push({ method, url: route.url });
    }
  });
  app.decorate(
    'tokens',
    new TokenService(config.JWT_SECRET, config.JWT_ACCESS_TTL, config.JWT_REFRESH_TTL),
  );

  await database(app);
  await rateLimit(app);
  await storage(app, { storage: storageImpl });
  await search(app, { search: searchImpl });
  await ai(app, { ai: aiImpl });

  if (startQueue) {
    await queue(app);
    if (config.WORKER_ENABLED) {
      startDocumentWorker(app);
    }
  }
  await requestContext(app);
  registerErrorHandlers(app);

  await app.register(multipart, {
    limits: { fileSize: config.STORAGE_MAX_UPLOAD_BYTES, files: 1, fields: 10 },
  });

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(meRoutes);
  await app.register(workspaceRoutes);
  await app.register(roleRoutes);
  await app.register(memberRoutes);
  await app.register(documentTypeRoutes);
  await app.register(collectionRoutes);
  await app.register(documentRoutes);
  await app.register(extractedFieldRoutes);
  await app.register(detectionRoutes);
  await app.register(findingRoutes);
  await app.register(searchRoutes);
  await app.register(outputRoutes);
  await app.register(versionRoutes);
  await app.register(auditRoutes);
  await app.register(metricRoutes);
  await app.register(adminRoutes);

  return app;
}
