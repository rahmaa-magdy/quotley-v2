
CREATE INDEX document_version_sha256_idx ON document_version (workspace_id, sha256);

CREATE INDEX document_archive_idx ON document (workspace_id, archived_at, created_at DESC);

CREATE INDEX collection_parent_idx ON collection (workspace_id, parent_id);
