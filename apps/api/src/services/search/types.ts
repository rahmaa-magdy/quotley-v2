/**
 Contract between search and backend to detrmine which data send and what data is returned
 */

export interface SearchServiceAnchor {
  pointId: string;
  anchorId: string;
  workspaceId: string;
  versionId: string;
  documentId: string;
  chunkNo: number;
  vector: number[];
  locatorKind: string;
  pageNo: number | null;
  sheetName: string | null;
}

export interface SearchServiceHit {
  anchorId: string;
  score: number;
}

export interface SearchServiceQuery {
  vector: number[];
  allowedVersionIds: string[];
  limit: number;
}

export interface SearchServiceClient {
  ensureIndex(): Promise<void>;
  replaceVersion(versionId: string, anchors: SearchServiceAnchor[]): Promise<void>;
  deleteVersion(versionId: string): Promise<void>;
  query(input: SearchServiceQuery): Promise<SearchServiceHit[]>;
}
