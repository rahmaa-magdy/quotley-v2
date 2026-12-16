
ALTER TABLE source_anchor
  ADD COLUMN search_tsv tsvector
    GENERATED ALWAYS AS (to_tsvector('english', coalesce(passage, ''))) STORED;

CREATE INDEX source_anchor_search_idx ON source_anchor USING gin (search_tsv);
CREATE INDEX source_anchor_version_lookup_idx ON source_anchor (workspace_id, version_id);
CREATE INDEX document_grant_member_idx ON document_grant (workspace_id, document_id, member_id);
CREATE INDEX document_grant_role_idx ON document_grant (workspace_id, document_id, role_id);
CREATE INDEX version_control_published_idx ON version_control (workspace_id, document_id)
  WHERE approval_state = 'approved' AND published_at IS NOT NULL AND retired_at IS NULL;
