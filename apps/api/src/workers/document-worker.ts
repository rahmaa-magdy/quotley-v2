import type { FastifyInstance } from 'fastify';
import { DOCUMENT_QUEUE } from '../plugins/queue.js';
import { processVersion } from '../services/pipeline.js';

export interface DocumentJobData {
  workspace_id: string;
  document_id: string;
  version_id: string;
}

/**
Document WorkerDocument Worker ==> get the files user upload from the queue
and run Processing Pipeline on it in the background
 */
export function startDocumentWorker(app: FastifyInstance): void {
  void app.boss.work<DocumentJobData>(
    DOCUMENT_QUEUE,
    { pollingIntervalSeconds: 1, batchSize: 1 },
    async (jobs) => {
      for (const job of jobs) {
        const data = job.data;
        app.log.info({ job_id: job.id, version_id: data.version_id }, 'document_processing_started');

        await processVersion(
          {
            db: app.db,
            ai: app.ai,
            search: app.searchService,
            storage: app.storage,
            embeddingModel: app.config.AI_SERVICE_MODE === 'http' ? 'ai-service' : 'stub',
            enqueueReprocess: async (input) => {
              await app.boss.send(
                DOCUMENT_QUEUE,
                {
                  workspace_id: input.workspaceId,
                  document_id: input.documentId,
                  version_id: input.versionId,
                },
                { singletonKey: `${input.versionId}:reclassify`, retryLimit: 5, retryBackoff: true },
              );
              app.log.info({ version_id: input.versionId }, 'document_reprocessing_queued');
            },
          },
          {
            workspaceId: data.workspace_id,
            documentId: data.document_id,
            versionId: data.version_id,
          },
        );
      }
    },
  );

  app.log.info({ queue: DOCUMENT_QUEUE }, 'document_worker_started');
}
