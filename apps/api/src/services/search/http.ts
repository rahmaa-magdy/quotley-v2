import type { AppConfig } from '../../config.js';
import type {
  SearchServiceClient,
  SearchServiceHit,
  SearchServiceQuery,
} from './types.js';

/**
 Backend Integration between saerch service and backend search
 */
export function createHttpSearchService(config: AppConfig): SearchServiceClient {
  const base = config.SEARCH_SERVICE_URL.replace(/\/$/, '');
  const timeout = config.SEARCH_SERVICE_TIMEOUT_MS;

  async function call(path: string, init: RequestInit): Promise<unknown> {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`search service ${path} answered ${response.status}: ${detail.slice(0, 200)}`);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  return {
    async ensureIndex() {
      await call('/index', { method: 'PUT', body: JSON.stringify({ collection: config.QDRANT_COLLECTION }) });
    },

    async replaceVersion(versionId, anchors) {
      await call(`/index/versions/${versionId}`, {
        method: 'PUT',
        body: JSON.stringify({
          anchors: anchors.map((anchor) => ({
            point_id: anchor.pointId,
            anchor_id: anchor.anchorId,
            workspace_id: anchor.workspaceId,
            version_id: anchor.versionId,
            document_id: anchor.documentId,
            chunk_no: anchor.chunkNo,
            vector: anchor.vector,
            locator_kind: anchor.locatorKind,
            page_no: anchor.pageNo,
            sheet_name: anchor.sheetName,
          })),
        }),
      });
    },

    async deleteVersion(versionId) {
      await call(`/index/versions/${versionId}`, { method: 'DELETE' });
    },

    async query(input: SearchServiceQuery): Promise<SearchServiceHit[]> {
      if (input.allowedVersionIds.length === 0) return [];
      const body = (await call('/query', {
        method: 'POST',
        body: JSON.stringify({
          vector: input.vector,
          allowed_version_ids: input.allowedVersionIds,
          limit: input.limit,
        }),
      })) as { hits?: { anchor_id: string; score: number }[] } | null;
      return (body?.hits ?? []).map((hit) => ({ anchorId: hit.anchor_id, score: hit.score }));
    },
  };
}
