import type { FastifyInstance } from 'fastify';
import { createSearchService } from '../services/search/index.js';
import type { SearchServiceClient } from '../services/search/types.js';

/**
 The Search Service preprations and make sure the index exists
 */
export async function search(
  app: FastifyInstance,
  options: { search?: SearchServiceClient },
): Promise<void> {
  if (options.search) {
    app.decorate('searchService', options.search);
    return;
  }

  const client = createSearchService(app.config);
  app.decorate('searchService', client);

  try {
    await client.ensureIndex();
  } catch (error) {
    app.log.warn({ err: error }, 'search_index_check_failed');
  }
}
