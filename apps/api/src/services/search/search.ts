import type { Pool } from 'pg';
import {
  keywordHits,
  listSearchableVersionIds,
  loadVisibleAnchors,
  type SearchScopeFilters,
} from '../../repositories/search.js';
import type { AiServiceClient } from '../ai/types.js';
import type { SearchServiceClient } from './types.js';

/**
 * Smart search ==> run as Vector Search and Keyword Search and merge to get the answer
 */

export interface SearchDeps {
  db: Pool;
  ai: AiServiceClient;
  search: SearchServiceClient;
}

export interface SearchInput {
  workspaceId: string;
  memberId: string;
  roleIds: string[];
  query: string;
  filters: SearchScopeFilters;
  limit: number;
  offset: number;
}

export interface SearchHit {
  document_id: string;
  document_version_id: string;
  processing_run_id: string;
  document_title: string;
  anchor_id: string;
  locator_kind: string;
  page_no: number | null;
  sheet_name: string | null;
  cell_range: string | null;
  section_label: string | null;
  passage: string;
  snippet: string;
  score: number;
  matched_by: ('vector' | 'keyword')[];
  matching_passages: number;
}

export interface SearchOutcome {
  total: number;
  results: SearchHit[];
}

const RRF_K = 60;
const CANDIDATES = 100;
const SNIPPET_CHARS = 400;

export async function runSearch(deps: SearchDeps, input: SearchInput): Promise<SearchOutcome> {
  const allowed = await listSearchableVersionIds(
    deps.db,
    input.workspaceId,
    input.memberId,
    input.roleIds,
    input.filters,
  );

  if (allowed.length === 0) {
    return { total: 0, results: [] };
  }

  const fused = new Map<string, { score: number; matched: Set<'vector' | 'keyword'> }>();
  const add = (anchorId: string, half: 'vector' | 'keyword', rank: number): void => {
    const current = fused.get(anchorId) ?? { score: 0, matched: new Set<'vector' | 'keyword'>() };
    current.score += 1 / (RRF_K + rank + 1);
    current.matched.add(half);
    fused.set(anchorId, current);
  };

  const [vector] = await deps.ai.embed([input.query]);
  if (vector && vector.length > 0) {
    const hits = await deps.search.query({
      vector,
      allowedVersionIds: allowed,
      limit: CANDIDATES,
    });
    hits.forEach((hit, rank) => add(hit.anchorId, 'vector', rank));
  }

  const keyword = await keywordHits(deps.db, input.workspaceId, allowed, input.query, CANDIDATES);
  keyword.forEach((hit, rank) => add(hit.anchor_id, 'keyword', rank));

  if (fused.size === 0) {
    return { total: 0, results: [] };
  }

  const ranked = [...fused.entries()]
    .sort((left, right) => right[1].score - left[1].score || left[0].localeCompare(right[0]))
    .map(([anchorId]) => anchorId);
  const stillVisible = await listSearchableVersionIds(
    deps.db,
    input.workspaceId,
    input.memberId,
    input.roleIds,
    input.filters,
  );
  const anchors = await loadVisibleAnchors(deps.db, input.workspaceId, ranked, stillVisible);
  const byId = new Map(anchors.map((anchor) => [anchor.anchor_id, anchor]));

  const results: SearchHit[] = [];
  const seen = new Map<string, SearchHit>();
  for (const anchorId of ranked) {
    const anchor = byId.get(anchorId);
    if (!anchor) continue;
    const rank = fused.get(anchorId);
    const existing = seen.get(anchor.version_id);
    if (existing) {
      existing.matching_passages += 1;
      continue;
    }
    const hit: SearchHit = {
      document_id: anchor.document_id,
      document_version_id: anchor.version_id,
      processing_run_id: anchor.processing_run_id,
      document_title: anchor.document_title,
      anchor_id: anchor.anchor_id,
      locator_kind: anchor.locator_kind,
      page_no: anchor.page_no,
      sheet_name: anchor.sheet_name,
      cell_range: anchor.cell_range,
      section_label: anchor.section_label,
      passage: anchor.passage,
      snippet: anchor.passage.slice(0, SNIPPET_CHARS),
      score: Number((rank?.score ?? 0).toFixed(6)),
      matched_by: [...(rank?.matched ?? [])].sort(),
      matching_passages: 1,
    };
    seen.set(anchor.version_id, hit);
    results.push(hit);
  }

  return {
    total: results.length,
    results: results.slice(input.offset, input.offset + input.limit),
  };
}
