
CREATE INDEX finding_run_idx ON finding (workspace_id, run_id);
CREATE INDEX finding_document_idx ON finding_evidence (workspace_id, version_id);
CREATE INDEX detection_input_version_idx ON detection_input (workspace_id, version_id);
CREATE INDEX detection_rule_key_idx ON detection_rule (workspace_id, rule_key, revision_no DESC);
