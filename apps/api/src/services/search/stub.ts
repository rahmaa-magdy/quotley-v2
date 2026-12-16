import type { AppConfig } from '../../config.js';
import type {
  SearchServiceAnchor,
  SearchServiceClient,
  SearchServiceHit,
  SearchServiceQuery,
} from './types.js';

/**
stub search service for testing
 */
export function createStubSearchService(config: AppConfig): SearchServiceClient {
  const base = config.QDRANT_URL.replace(/\/$/, '');
  const collection = config.QDRANT_COLLECTION;

  async function call(path: string, init: RequestInit): Promise<unknown> {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`search service stub ${path} answered ${response.status}: ${detail.slice(0, 200)}`);
    }
    return response.json();
  }

  async function deleteVersion(versionId: string): Promise<void> {
    await call(`/collections/${collection}/points/delete?wait=true`, {
      method: 'POST',
      body: JSON.stringify({
        filter: { must: [{ key: 'version_id', match: { value: versionId } }] },
      }),
    });
  }

  return {
    async ensureIndex() {
      const created = await fetch(`${base}/collections/${collection}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          vectors: { size: config.QDRANT_VECTOR_SIZE, distance: 'Cosine' },
        }),
      });
      // 409 means it is already there with a compatible shape.
      if (!created.ok && created.status !== 409) {
        throw new Error(`search service stub collection: ${created.status} ${await created.text()}`);
      }
    },

    deleteVersion,

    async replaceVersion(versionId, anchors: SearchServiceAnchor[]) {
      await deleteVersion(versionId);
      if (anchors.length === 0) return;
      await call(`/collections/${collection}/points?wait=true`, {
        method: 'PUT',
        body: JSON.stringify({
          points: anchors.map((anchor) => ({
            id: anchor.pointId,
            vector: anchor.vector,
            payload: {
              workspace_id: anchor.workspaceId,
              version_id: anchor.versionId,
              document_id: anchor.documentId,
              anchor_id: anchor.anchorId,
              chunk_no: anchor.chunkNo,
              locator_kind: anchor.locatorKind,
              page_no: anchor.pageNo,
              sheet_name: anchor.sheetName,
            },
          })),
        }),
      });
    },

    async query(input: SearchServiceQuery): Promise<SearchServiceHit[]> {
      if (input.allowedVersionIds.length === 0) return [];
      const body = JSON.stringify({
        query: input.vector,
        limit: input.limit,
        with_payload: true,
        filter: { must: [{ key: 'version_id', match: { any: input.allowedVersionIds } }] },
      });
      let response = await fetch(`${base}/collections/${collection}/points/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      if (response.status === 404) {
        // Qdrant before 1.10 answered on /points/search.
        response = await fetch(`${base}/collections/${collection}/points/search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            vector: input.vector,
            limit: input.limit,
            with_payload: true,
            filter: { must: [{ key: 'version_id', match: { any: input.allowedVersionIds } }] },
          }),
        });
      }
      if (!response.ok) {
        throw new Error(`search service stub query: ${response.status}`);
      }
      const payload = (await response.json()) as {
        result?:
          | { points?: { id: string; score: number; payload?: Record<string, unknown> }[] }
          | { id: string; score: number; payload?: Record<string, unknown> }[];
      };
      const hits = Array.isArray(payload.result) ? payload.result : (payload.result?.points ?? []);
      return hits
        .map((hit) => ({
          anchorId: String(hit.payload?.anchor_id ?? hit.id),
          score: hit.score,
        }))
        .filter((hit) => hit.anchorId.length > 0);
    },
  };
}
