import type { FastifyInstance } from 'fastify';
import { createAiClient, type AiServiceClient } from '../services/ai/index.js';

/** the AI service boundary. Stubbed unless AI_SERVICE_MODE=http. */
export async function ai(app: FastifyInstance, options: { ai?: AiServiceClient }): Promise<void> {
  app.decorate('ai', options.ai ?? createAiClient(app.config));

  if (!options.ai && app.config.AI_SERVICE_MODE === 'stub') {
    app.log.warn(
      'AI_SERVICE_MODE=stub: OCR and extraction return synthetic content. ' +
        'The pipeline is real; the reading is not.',
    );
  }
}
