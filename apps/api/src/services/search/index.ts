import type { AppConfig } from '../../config.js';
import { createHttpSearchService } from './http.js';
import { createStubSearchService } from './stub.js';
import type { SearchServiceClient } from './types.js';

export type { SearchServiceAnchor, SearchServiceClient, SearchServiceHit, SearchServiceQuery } from './types.js';

/** preparing search service that backend use */
export function createSearchService(config: AppConfig): SearchServiceClient {
  return config.SEARCH_SERVICE_MODE === 'http'
    ? createHttpSearchService(config)
    : createStubSearchService(config);
}
