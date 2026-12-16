CREATE OR REPLACE FUNCTION audit_event_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_event is append only: % is refused', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_event_no_change
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION audit_event_append_only();

REVOKE UPDATE, DELETE ON audit_event FROM PUBLIC;

CREATE INDEX audit_event_occurred_idx
  ON audit_event (workspace_id, occurred_at DESC, id);

CREATE INDEX audit_event_actor_idx
  ON audit_event (workspace_id, actor_member_id, occurred_at DESC);

CREATE INDEX version_control_document_lifecycle_idx
  ON version_control (workspace_id, document_id, published_at DESC);
