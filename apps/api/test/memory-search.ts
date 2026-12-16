import type {
  SearchServiceAnchor,
  SearchServiceClient,
  SearchServiceHit,
  SearchServiceQuery,
} from '../src/services/search/types.js';

/**
 * An in-memory stand-in for the Search Service, so the suite runs with no
 * search service and no Qdrant. It ranks by cosine similarity, which is enough
 * to prove the backend merges two rankings and never shows what it did not
 * allow.
 */
export class MemorySearch implements SearchServiceClient {
  readonly anchors = new Map<string, SearchServiceAnchor>();
  /** The version ids the backend allowed on the last query, so a test can assert the filter. */
  lastAllowedVersionIds: string[] | null = null;
  /** Runs inside a query, so a test can change permissions while the search is in flight. */
  onQuery?: () => Promise<void>;

  async ensureIndex(): Promise<void> {}

  async deleteVersion(versionId: string): Promise<void> {
    for (const [id, anchor] of this.anchors) {
      if (anchor.versionId === versionId) this.anchors.delete(id);
    }
  }

  async replaceVersion(versionId: string, anchors: SearchServiceAnchor[]): Promise<void> {
    await this.deleteVersion(versionId);
    for (const anchor of anchors) {
      this.anchors.set(anchor.anchorId, anchor);
    }
  }

  async query(input: SearchServiceQuery): Promise<SearchServiceHit[]> {
    this.lastAllowedVersionIds = [...input.allowedVersionIds];
    if (this.onQuery) await this.onQuery();
    const allowed = new Set(input.allowedVersionIds);
    return [...this.anchors.values()]
      .filter((anchor) => allowed.has(anchor.versionId))
      .map((anchor) => ({ anchorId: anchor.anchorId, score: cosine(input.vector, anchor.vector) }))
      .filter((hit) => hit.score > 0)
      .sort((left, right) => right.score - left.score || left.anchorId.localeCompare(right.anchorId))
      .slice(0, input.limit);
  }
}

function cosine(left: number[], right: number[]): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}
