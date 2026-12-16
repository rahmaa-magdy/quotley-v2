DROP INDEX IF EXISTS version_control_published_idx;
DROP INDEX IF EXISTS document_grant_role_idx;
DROP INDEX IF EXISTS document_grant_member_idx;
DROP INDEX IF EXISTS source_anchor_version_lookup_idx;
DROP INDEX IF EXISTS source_anchor_search_idx;
ALTER TABLE source_anchor DROP COLUMN IF EXISTS search_tsv;

