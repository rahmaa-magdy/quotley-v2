DROP INDEX IF EXISTS version_control_document_lifecycle_idx;
DROP INDEX IF EXISTS audit_event_actor_idx;
DROP INDEX IF EXISTS audit_event_occurred_idx;
GRANT UPDATE, DELETE ON audit_event TO PUBLIC;
DROP TRIGGER IF EXISTS audit_event_no_change ON audit_event;
DROP FUNCTION IF EXISTS audit_event_append_only();

