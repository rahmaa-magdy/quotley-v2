CREATE TYPE membership_status AS ENUM (
  'invited', 'active', 'suspended', 'deactivated'
);

CREATE TYPE document_visibility AS ENUM (
  'normal', 'restricted'
);

CREATE TYPE version_control_approval_state AS ENUM (
  'draft', 'approved', 'rejected'
);

CREATE TYPE finding_review_state AS ENUM (
  'open', 'acknowledged', 'resolved', 'dismissed'
);

CREATE TYPE extracted_field_review_state AS ENUM (
  'needs_review', 'corrected', 'confirmed'
);

CREATE TYPE output_claim_support_state AS ENUM (
  'supported', 'partial', 'conflicting', 'insufficient'
);

CREATE TYPE derived_output_lifecycle AS ENUM (
  'draft', 'generated', 'saved', 'archived'
);

CREATE TYPE finding_severity AS ENUM (
  'low', 'medium', 'high', 'critical'
);

CREATE TYPE detection_rule_issue_kind AS ENUM (
  'value_mismatch', 'missing_value', 'duplicate', 'out_of_range', 'stale'
);

CREATE TYPE collection_document_association_state AS ENUM (
  'proposed', 'confirmed', 'rejected'
);

CREATE TABLE workspace (
  id         uuid PRIMARY KEY,
  name       text NOT NULL,
  timezone   text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE user_account (
  id            uuid PRIMARY KEY,
  auth_subject  text NOT NULL UNIQUE,
  email         text NOT NULL UNIQUE,
  display_name  text NOT NULL,
  status        text NOT NULL DEFAULT 'active',
  created_at    timestamptz NOT NULL DEFAULT now(),
  password_hash text
);

CREATE TABLE membership (
  workspace_id    uuid NOT NULL REFERENCES workspace (id),
  id              uuid NOT NULL,
  user_id         uuid NOT NULL REFERENCES user_account (id),
  department_key  text,
  status          membership_status NOT NULL DEFAULT 'invited',
  joined_at       timestamptz,
  deactivated_at  timestamptz,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, user_id)
);

CREATE TABLE workspace_role (
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  id           uuid NOT NULL,
  role_key     text NOT NULL,
  name         text NOT NULL,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, role_key)
);

CREATE TABLE role_permission (
  workspace_id uuid NOT NULL,
  role_id      uuid NOT NULL,
  action_code  text NOT NULL,
  PRIMARY KEY (workspace_id, role_id, action_code),
  FOREIGN KEY (workspace_id, role_id) REFERENCES workspace_role (workspace_id, id)
);

CREATE TABLE member_role (
  workspace_id uuid NOT NULL,
  member_id    uuid NOT NULL,
  role_id      uuid NOT NULL,
  PRIMARY KEY (workspace_id, member_id, role_id),
  FOREIGN KEY (workspace_id, member_id) REFERENCES membership (workspace_id, id),
  FOREIGN KEY (workspace_id, role_id) REFERENCES workspace_role (workspace_id, id)
);

CREATE TABLE document_type (
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  id           uuid NOT NULL,
  type_key     text NOT NULL,
  name         text NOT NULL,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, type_key)
);

CREATE TABLE type_profile (
  workspace_id uuid NOT NULL,
  id           uuid NOT NULL,
  type_id      uuid NOT NULL,
  revision_no  integer NOT NULL,
  field_schema jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, type_id, revision_no),
  FOREIGN KEY (workspace_id, type_id) REFERENCES document_type (workspace_id, id)
);

CREATE TABLE document (
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  id           uuid NOT NULL,
  type_id      uuid NOT NULL,
  title        text NOT NULL,
  visibility   document_visibility NOT NULL DEFAULT 'normal',
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, type_id) REFERENCES document_type (workspace_id, id),
  FOREIGN KEY (workspace_id, created_by) REFERENCES membership (workspace_id, id)
);

CREATE TABLE collection (
  workspace_id          uuid NOT NULL REFERENCES workspace (id),
  id                    uuid NOT NULL,
  parent_id             uuid,
  collection_kind       text NOT NULL,
  custom_category_key   text,
  reference_code        text,
  name                  text NOT NULL,
  created_by            uuid NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, parent_id) REFERENCES collection (workspace_id, id),
  FOREIGN KEY (workspace_id, created_by) REFERENCES membership (workspace_id, id)
);

CREATE TABLE document_version (
  workspace_id  uuid NOT NULL,
  id            uuid NOT NULL,
  document_id   uuid NOT NULL,
  revision_no   integer NOT NULL,
  origin        text NOT NULL,
  file_ref      text NOT NULL,
  filename      text NOT NULL,
  media_type    text NOT NULL,
  byte_size     bigint NOT NULL,
  sha256        bytea NOT NULL,
  document_date date,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, document_id, revision_no),
  FOREIGN KEY (workspace_id, document_id) REFERENCES document (workspace_id, id),
  FOREIGN KEY (workspace_id, created_by) REFERENCES membership (workspace_id, id)
);

CREATE TABLE version_control (
  workspace_id    uuid NOT NULL,
  version_id      uuid NOT NULL,
  document_id     uuid NOT NULL,
  approval_state  version_control_approval_state NOT NULL DEFAULT 'draft',
  decided_by      uuid,
  decided_at      timestamptz,
  decision_note   text,
  effective_from  timestamptz,
  published_by    uuid,
  published_at    timestamptz,
  retired_at      timestamptz,
  PRIMARY KEY (workspace_id, version_id),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, document_id) REFERENCES document (workspace_id, id),
  FOREIGN KEY (workspace_id, decided_by) REFERENCES membership (workspace_id, id),
  FOREIGN KEY (workspace_id, published_by) REFERENCES membership (workspace_id, id)
);

CREATE TABLE collection_document (
  workspace_id          uuid NOT NULL,
  collection_id         uuid NOT NULL,
  document_id           uuid NOT NULL,
  association_state     collection_document_association_state NOT NULL DEFAULT 'proposed',
  verified_version_id   uuid,
  verified_by           uuid,
  resolution_note       text,
  added_at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, collection_id, document_id),
  FOREIGN KEY (workspace_id, collection_id) REFERENCES collection (workspace_id, id),
  FOREIGN KEY (workspace_id, document_id) REFERENCES document (workspace_id, id),
  FOREIGN KEY (workspace_id, verified_version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, verified_by) REFERENCES membership (workspace_id, id)
);

CREATE TABLE document_link (
  workspace_id      uuid NOT NULL,
  from_document_id  uuid NOT NULL,
  to_document_id    uuid NOT NULL,
  link_kind         text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, from_document_id, to_document_id, link_kind),
  FOREIGN KEY (workspace_id, from_document_id) REFERENCES document (workspace_id, id),
  FOREIGN KEY (workspace_id, to_document_id) REFERENCES document (workspace_id, id)
);
CREATE TABLE document_grant (
  workspace_id uuid NOT NULL,
  id           uuid NOT NULL,
  document_id  uuid NOT NULL,
  member_id    uuid,
  role_id      uuid,
  granted_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  CHECK (member_id IS NOT NULL OR role_id IS NOT NULL),
  FOREIGN KEY (workspace_id, document_id) REFERENCES document (workspace_id, id),
  FOREIGN KEY (workspace_id, member_id) REFERENCES membership (workspace_id, id),
  FOREIGN KEY (workspace_id, role_id) REFERENCES workspace_role (workspace_id, id)
);

CREATE TABLE processing_run (
  workspace_id     uuid NOT NULL,
  id               uuid NOT NULL,
  version_id       uuid NOT NULL,
  profile_id       uuid NOT NULL,
  attempt_no       integer NOT NULL,
  pipeline_key     text NOT NULL,
  embedding_model  text,
  chunk_bundle_key text,
  state            text NOT NULL,
  opened_at        timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz,
  published_at     timestamptz,
  retired_at       timestamptz,
  error_text       text,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, version_id, attempt_no),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, profile_id) REFERENCES type_profile (workspace_id, id)
);

CREATE TABLE source_anchor (
  workspace_id      uuid NOT NULL,
  id                uuid NOT NULL,
  version_id        uuid NOT NULL,
  run_id            uuid NOT NULL,
  chunk_no          integer NOT NULL,
  locator_kind      text NOT NULL,
  page_no           integer,
  sheet_name        text,
  cell_range        text,
  section_label     text,
  locator_json      jsonb,
  text_byte_start   bigint,
  text_byte_length  integer,
  passage           text NOT NULL,
  qdrant_point_id   uuid,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, run_id, chunk_no),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, run_id) REFERENCES processing_run (workspace_id, id)
);

CREATE TABLE extracted_field (
  workspace_id      uuid NOT NULL,
  id                uuid NOT NULL,
  version_id        uuid NOT NULL,
  run_id            uuid NOT NULL,
  anchor_id         uuid,
  item_key          text,
  field_key         text NOT NULL,
  occurrence        integer NOT NULL DEFAULT 1,
  raw_value         text,
  value_text        text,
  value_number      numeric,
  value_date        date,
  value_boolean     boolean,
  unit_code         text,
  currency_code     varchar(3),
  confidence        numeric,
  review_state      extracted_field_review_state NOT NULL DEFAULT 'needs_review',
  reviewed_text     text,
  reviewed_number   numeric,
  reviewed_date     date,
  reviewed_boolean  boolean,
  reviewed_by       uuid,
  reviewed_at       timestamptz,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, run_id) REFERENCES processing_run (workspace_id, id),
  FOREIGN KEY (workspace_id, anchor_id) REFERENCES source_anchor (workspace_id, id),
  FOREIGN KEY (workspace_id, reviewed_by) REFERENCES membership (workspace_id, id)
);

CREATE TABLE detection_rule (
  workspace_id uuid NOT NULL REFERENCES workspace (id),
  id           uuid NOT NULL,
  rule_key     text NOT NULL,
  revision_no  integer NOT NULL,
  issue_kind   detection_rule_issue_kind NOT NULL,
  rule_config  jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, rule_key, revision_no)
);

CREATE TABLE detection_run (
  workspace_id uuid NOT NULL,
  id           uuid NOT NULL,
  rule_id      uuid NOT NULL,
  collection_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  state        text NOT NULL,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  evaluated_at timestamptz,
  ended_at     timestamptz,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, rule_id) REFERENCES detection_rule (workspace_id, id),
  FOREIGN KEY (workspace_id, collection_id) REFERENCES collection (workspace_id, id),
  FOREIGN KEY (workspace_id, requested_by) REFERENCES membership (workspace_id, id)
);

CREATE TABLE detection_input (
  workspace_id      uuid NOT NULL,
  run_id            uuid NOT NULL,
  version_id        uuid NOT NULL,
  processing_run_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, run_id, version_id),
  FOREIGN KEY (workspace_id, run_id) REFERENCES detection_run (workspace_id, id),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, processing_run_id) REFERENCES processing_run (workspace_id, id)
);

CREATE TABLE finding (
  workspace_id           uuid NOT NULL,
  id                     uuid NOT NULL,
  run_id                 uuid NOT NULL,
  dedupe_key             text NOT NULL,
  issue_key              text NOT NULL,
  severity               finding_severity NOT NULL,
  description            text NOT NULL,
  expected_value         jsonb,
  observed_value         jsonb,
  assigned_to            uuid,
  due_date               date,
  acknowledged_at        timestamptz,
  review_state           finding_review_state NOT NULL DEFAULT 'open',
  reviewed_by            uuid,
  reviewed_at            timestamptz,
  resolution_version_id  uuid,
  resolution_note        text,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, dedupe_key),
  FOREIGN KEY (workspace_id, run_id) REFERENCES detection_run (workspace_id, id),
  FOREIGN KEY (workspace_id, assigned_to) REFERENCES membership (workspace_id, id),
  FOREIGN KEY (workspace_id, reviewed_by) REFERENCES membership (workspace_id, id),
  FOREIGN KEY (workspace_id, resolution_version_id) REFERENCES document_version (workspace_id, id)
);

CREATE TABLE finding_evidence (
  workspace_id       uuid NOT NULL,
  finding_id         uuid NOT NULL,
  evidence_no        integer NOT NULL,
  run_id             uuid NOT NULL,
  version_id         uuid NOT NULL,
  processing_run_id  uuid NOT NULL,
  anchor_id          uuid,
  extracted_field_id uuid,
  start_offset       integer,
  end_offset         integer,
  evidence_role      text NOT NULL,
  note               text,
  PRIMARY KEY (workspace_id, finding_id, evidence_no),
  FOREIGN KEY (workspace_id, finding_id) REFERENCES finding (workspace_id, id),
  FOREIGN KEY (workspace_id, run_id) REFERENCES detection_run (workspace_id, id),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, processing_run_id) REFERENCES processing_run (workspace_id, id),
  FOREIGN KEY (workspace_id, anchor_id) REFERENCES source_anchor (workspace_id, id),
  FOREIGN KEY (workspace_id, extracted_field_id) REFERENCES extracted_field (workspace_id, id)
);


CREATE TABLE derived_output (
  workspace_id       uuid NOT NULL,
  id                 uuid NOT NULL,
  parent_output_id   uuid,
  collection_id      uuid,
  output_kind        text NOT NULL,
  template_key       text,
  title              text,
  prompt             text NOT NULL,
  model_key          text,
  requested_by       uuid NOT NULL,
  lifecycle          derived_output_lifecycle NOT NULL DEFAULT 'draft',
  result_version_id  uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, parent_output_id) REFERENCES derived_output (workspace_id, id),
  FOREIGN KEY (workspace_id, collection_id) REFERENCES collection (workspace_id, id),
  FOREIGN KEY (workspace_id, requested_by) REFERENCES membership (workspace_id, id),
  FOREIGN KEY (workspace_id, result_version_id) REFERENCES document_version (workspace_id, id)
);

CREATE TABLE output_input (
  workspace_id      uuid NOT NULL,
  output_id         uuid NOT NULL,
  version_id        uuid NOT NULL,
  processing_run_id uuid NOT NULL,
  PRIMARY KEY (workspace_id, output_id, version_id),
  FOREIGN KEY (workspace_id, output_id) REFERENCES derived_output (workspace_id, id),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, processing_run_id) REFERENCES processing_run (workspace_id, id)
);

CREATE TABLE output_claim (
  workspace_id           uuid NOT NULL,
  id                     uuid NOT NULL,
  output_id              uuid NOT NULL,
  ordinal                integer NOT NULL,
  body                   text NOT NULL,
  support_state          output_claim_support_state NOT NULL,
  is_flagged_incorrect   boolean NOT NULL DEFAULT false,
  feedback_note          text,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, output_id, ordinal),
  FOREIGN KEY (workspace_id, output_id) REFERENCES derived_output (workspace_id, id)
);

CREATE TABLE claim_citation (
  workspace_id      uuid NOT NULL,
  claim_id          uuid NOT NULL,
  citation_no       integer NOT NULL,
  output_id         uuid NOT NULL,
  version_id        uuid NOT NULL,
  processing_run_id uuid NOT NULL,
  anchor_id         uuid NOT NULL,
  start_offset      integer,
  end_offset        integer,
  PRIMARY KEY (workspace_id, claim_id, citation_no),
  FOREIGN KEY (workspace_id, claim_id) REFERENCES output_claim (workspace_id, id),
  FOREIGN KEY (workspace_id, output_id) REFERENCES derived_output (workspace_id, id),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id),
  FOREIGN KEY (workspace_id, processing_run_id) REFERENCES processing_run (workspace_id, id),
  FOREIGN KEY (workspace_id, anchor_id) REFERENCES source_anchor (workspace_id, id)
);


CREATE TABLE audit_event (
  workspace_id     uuid NOT NULL REFERENCES workspace (id),
  id               uuid NOT NULL,
  actor_kind       text NOT NULL,
  actor_member_id  uuid,
  event_key        text NOT NULL,
  target_type      text NOT NULL,
  target_key       jsonb,
  document_id      uuid,
  version_id       uuid,
  occurred_at      timestamptz NOT NULL DEFAULT now(),
  details          jsonb,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, actor_member_id) REFERENCES membership (workspace_id, id),
  FOREIGN KEY (workspace_id, document_id) REFERENCES document (workspace_id, id),
  FOREIGN KEY (workspace_id, version_id) REFERENCES document_version (workspace_id, id)
);

CREATE VIEW v_effective_extracted_field AS
SELECT
  ef.workspace_id,
  ef.id AS extracted_field_id,
  ef.version_id,
  ef.run_id,
  ef.anchor_id,
  ef.item_key,
  ef.field_key,
  ef.occurrence,
  ef.review_state,
  CASE ef.review_state
    WHEN 'corrected' THEN 'reviewed'
    ELSE 'extracted'
  END AS value_source,
  CASE ef.review_state
    WHEN 'corrected' THEN ef.reviewed_text
    ELSE ef.value_text
  END AS effective_text,
  CASE ef.review_state
    WHEN 'corrected' THEN ef.reviewed_number
    ELSE ef.value_number
  END AS effective_number,
  CASE ef.review_state
    WHEN 'corrected' THEN ef.reviewed_date
    ELSE ef.value_date
  END AS effective_date,
  CASE ef.review_state
    WHEN 'corrected' THEN ef.reviewed_boolean
    ELSE ef.value_boolean
  END AS effective_boolean,
  ef.unit_code,
  ef.currency_code,
  ef.confidence,
  ef.raw_value,
  ef.reviewed_by,
  ef.reviewed_at
FROM extracted_field ef
WHERE ef.review_state IN ('corrected', 'confirmed');

CREATE INDEX membership_user_idx ON membership (user_id);
CREATE INDEX document_type_idx ON document (workspace_id, type_id);
CREATE INDEX document_created_at_idx ON document (workspace_id, created_at DESC);
CREATE INDEX document_version_document_idx ON document_version (workspace_id, document_id);
CREATE INDEX version_control_document_idx ON version_control (workspace_id, document_id);
CREATE INDEX collection_document_document_idx ON collection_document (workspace_id, document_id);
CREATE INDEX document_grant_document_idx ON document_grant (workspace_id, document_id);
CREATE INDEX processing_run_version_idx ON processing_run (workspace_id, version_id);
CREATE INDEX source_anchor_version_idx ON source_anchor (workspace_id, version_id);
CREATE INDEX extracted_field_version_idx ON extracted_field (workspace_id, version_id);
CREATE INDEX extracted_field_anchor_idx ON extracted_field (workspace_id, anchor_id);
CREATE INDEX detection_run_collection_idx ON detection_run (workspace_id, collection_id);
CREATE INDEX finding_review_state_idx ON finding (workspace_id, review_state);
CREATE INDEX finding_evidence_finding_idx ON finding_evidence (workspace_id, finding_id);
CREATE INDEX output_input_output_idx ON output_input (workspace_id, output_id);
CREATE INDEX output_claim_output_idx ON output_claim (workspace_id, output_id);
CREATE INDEX claim_citation_claim_idx ON claim_citation (workspace_id, claim_id);
CREATE INDEX audit_event_target_idx ON audit_event (workspace_id, target_type, occurred_at DESC);
CREATE INDEX audit_event_document_idx ON audit_event (workspace_id, document_id);
