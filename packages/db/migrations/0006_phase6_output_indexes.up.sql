
CREATE INDEX derived_output_list_idx
  ON derived_output (workspace_id, created_at DESC);

CREATE INDEX derived_output_requester_idx
  ON derived_output (workspace_id, requested_by, created_at DESC);

CREATE INDEX output_input_version_lookup_idx
  ON output_input (workspace_id, version_id);

CREATE INDEX claim_citation_anchor_idx
  ON claim_citation (workspace_id, anchor_id);
