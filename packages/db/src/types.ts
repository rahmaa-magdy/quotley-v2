export type MembershipStatus = 'invited' | 'active' | 'suspended' | 'deactivated';
export type DocumentVisibility = 'normal' | 'restricted';
export type VersionControlApprovalState = 'draft' | 'approved' | 'rejected';
export type FindingReviewState = 'open' | 'acknowledged' | 'resolved' | 'dismissed';
export type ExtractedFieldReviewState = 'needs_review' | 'corrected' | 'confirmed';
export type OutputClaimSupportState = 'supported' | 'partial' | 'conflicting' | 'insufficient';
export type DerivedOutputLifecycle = 'draft' | 'generated' | 'saved' | 'archived';
export type FindingSeverity = 'low' | 'medium' | 'high' | 'critical';
export type DetectionRuleIssueKind =
  | 'value_mismatch'
  | 'missing_value'
  | 'duplicate'
  | 'out_of_range'
  | 'stale';
export type CollectionDocumentAssociationState = 'proposed' | 'confirmed' | 'rejected';

export interface Workspace {
  id: string;
  name: string;
  timezone: string;
  created_at: Date;
}

export interface UserAccount {
  id: string;
  auth_subject: string;
  email: string;
  display_name: string;
  status: string;
  created_at: Date;
  password_hash: string | null;
}

export interface Membership {
  workspace_id: string;
  id: string;
  user_id: string;
  department_key: string | null;
  status: MembershipStatus;
  joined_at: Date | null;
  deactivated_at: Date | null;
}

export interface WorkspaceRole {
  workspace_id: string;
  id: string;
  role_key: string;
  name: string;
}

export interface RolePermission {
  workspace_id: string;
  role_id: string;
  action_code: string;
}

export interface MemberRole {
  workspace_id: string;
  member_id: string;
  role_id: string;
}

export interface DocumentGrant {
  workspace_id: string;
  id: string;
  document_id: string;
  member_id: string | null;
  role_id: string | null;
  granted_at: Date;
}

export interface DocumentType {
  workspace_id: string;
  id: string;
  type_key: string;
  name: string;
}

export interface TypeProfile {
  workspace_id: string;
  id: string;
  type_id: string;
  revision_no: number;
  field_schema: unknown;
  created_at: Date;
}

export interface Document {
  workspace_id: string;
  id: string;
  type_id: string;
  title: string;
  visibility: DocumentVisibility;
  created_by: string;
  created_at: Date;
  archived_at: Date | null;
}

export interface Collection {
  workspace_id: string;
  id: string;
  parent_id: string | null;
  collection_kind: string;
  custom_category_key: string | null;
  reference_code: string | null;
  name: string;
  created_by: string;
  created_at: Date;
}

export interface CollectionDocument {
  workspace_id: string;
  collection_id: string;
  document_id: string;
  association_state: CollectionDocumentAssociationState;
  verified_version_id: string | null;
  verified_by: string | null;
  resolution_note: string | null;
  added_at: Date;
}

export interface DocumentLink {
  workspace_id: string;
  from_document_id: string;
  to_document_id: string;
  link_kind: string;
  created_at: Date;
}
export interface DocumentVersion {
  workspace_id: string;
  id: string;
  document_id: string;
  revision_no: number;
  origin: string;
  file_ref: string;
  filename: string;
  media_type: string;
  byte_size: string;
  sha256: Buffer;
  document_date: string | null;
  created_by: string;
  created_at: Date;
}

export interface ProcessingRun {
  workspace_id: string;
  id: string;
  version_id: string;
  profile_id: string;
  attempt_no: number;
  pipeline_key: string;
  embedding_model: string | null;
  chunk_bundle_key: string | null;
  state: string;
  opened_at: Date;
  ended_at: Date | null;
  published_at: Date | null;
  retired_at: Date | null;
  error_text: string | null;
}

export interface SourceAnchor {
  workspace_id: string;
  id: string;
  version_id: string;
  run_id: string;
  chunk_no: number;
  locator_kind: string;
  page_no: number | null;
  sheet_name: string | null;
  cell_range: string | null;
  section_label: string | null;
  locator_json: unknown;
  text_byte_start: string | null;
  text_byte_length: number | null;
  passage: string;
  qdrant_point_id: string | null;
}

export interface ExtractedField {
  workspace_id: string;
  id: string;
  version_id: string;
  run_id: string;
  anchor_id: string | null;
  item_key: string | null;
  field_key: string;
  occurrence: number;
  raw_value: string | null;
  value_text: string | null;
  value_number: string | null;
  value_date: string | null;
  value_boolean: boolean | null;
  unit_code: string | null;
  currency_code: string | null;
  confidence: string | null;
  review_state: ExtractedFieldReviewState;
  reviewed_text: string | null;
  reviewed_number: string | null;
  reviewed_date: string | null;
  reviewed_boolean: boolean | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
}

export interface DetectionRule {
  workspace_id: string;
  id: string;
  rule_key: string;
  revision_no: number;
  issue_kind: DetectionRuleIssueKind;
  rule_config: unknown;
  created_at: Date;
}

export interface DetectionRun {
  workspace_id: string;
  id: string;
  rule_id: string;
  collection_id: string;
  requested_by: string;
  state: string;
  opened_at: Date;
  evaluated_at: Date | null;
  ended_at: Date | null;
}

export interface DetectionInput {
  workspace_id: string;
  run_id: string;
  version_id: string;
  processing_run_id: string;
}

export interface Finding {
  workspace_id: string;
  id: string;
  run_id: string;
  dedupe_key: string;
  issue_key: string;
  severity: FindingSeverity;
  description: string;
  expected_value: unknown;
  observed_value: unknown;
  assigned_to: string | null;
  due_date: string | null;
  acknowledged_at: Date | null;
  review_state: FindingReviewState;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  resolution_version_id: string | null;
  resolution_note: string | null;
}

export interface FindingEvidence {
  workspace_id: string;
  finding_id: string;
  evidence_no: number;
  run_id: string;
  version_id: string;
  processing_run_id: string;
  anchor_id: string | null;
  extracted_field_id: string | null;
  start_offset: number | null;
  end_offset: number | null;
  evidence_role: string;
  note: string | null;
}
export interface DerivedOutput {
  workspace_id: string;
  id: string;
  parent_output_id: string | null;
  collection_id: string | null;
  output_kind: string;
  template_key: string | null;
  title: string | null;
  prompt: string;
  model_key: string | null;
  requested_by: string;
  lifecycle: DerivedOutputLifecycle;
  result_version_id: string | null;
  created_at: Date;
  finished_at: Date | null;
}

export interface OutputInput {
  workspace_id: string;
  output_id: string;
  version_id: string;
  processing_run_id: string;
}

export interface OutputClaim {
  workspace_id: string;
  id: string;
  output_id: string;
  ordinal: number;
  body: string;
  support_state: OutputClaimSupportState;
  is_flagged_incorrect: boolean;
  feedback_note: string | null;
}

export interface ClaimCitation {
  workspace_id: string;
  claim_id: string;
  citation_no: number;
  output_id: string;
  version_id: string;
  processing_run_id: string;
  anchor_id: string;
  start_offset: number | null;
  end_offset: number | null;
}
export interface VersionControl {
  workspace_id: string;
  version_id: string;
  document_id: string;
  approval_state: VersionControlApprovalState;
  decided_by: string | null;
  decided_at: Date | null;
  decision_note: string | null;
  effective_from: Date | null;
  published_by: string | null;
  published_at: Date | null;
  retired_at: Date | null;
}

export interface AuditEvent {
  workspace_id: string;
  id: string;
  actor_kind: string;
  actor_member_id: string | null;
  event_key: string;
  target_type: string;
  target_key: unknown;
  document_id: string | null;
  version_id: string | null;
  occurred_at: Date;
  details: unknown;
}

export interface EffectiveExtractedField {
  workspace_id: string;
  extracted_field_id: string;
  version_id: string;
  run_id: string;
  anchor_id: string | null;
  item_key: string | null;
  field_key: string;
  occurrence: number;
  review_state: ExtractedFieldReviewState;
  value_source: 'reviewed' | 'extracted';
  effective_text: string | null;
  effective_number: string | null;
  effective_date: string | null;
  effective_boolean: boolean | null;
  unit_code: string | null;
  currency_code: string | null;
  confidence: string | null;
  raw_value: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
}
