
export const ACTION_CODES = {
  organizations: ['workspace.manage', 'member.manage', 'role.manage', 'document.grant'],
  organize: ['document.view', 'collection.manage', 'type.manage'],
  upload: ['document.upload', 'field.correct', 'search.run'],
  detection: ['detection.run', 'finding.close'],
  retrieval: ['output.generate'],
  publishing: ['history.view', 'document.publish', 'document.archive'],
} as const;

export const ALL_ACTION_CODES: readonly string[] = [
  ...ACTION_CODES.organizations,
  ...ACTION_CODES.organize,
  ...ACTION_CODES.upload,
  ...ACTION_CODES.detection,
  ...ACTION_CODES.retrieval,
  ...ACTION_CODES.publishing,
];

export const ROLE_KEYS = {
  user: 'user',
  workspaceAdmin: 'workspace_admin',
  workspaceMember: 'workspace_member',
  reviewerApprover: 'reviewer_approver',
  auditor: 'auditor',
} as const;

export type RoleKey = (typeof ROLE_KEYS)[keyof typeof ROLE_KEYS];

export interface RoleDefinition {
  roleKey: RoleKey;
  name: string;
  actionCodes: readonly string[];
}
export const ROLE_MATRIX: readonly RoleDefinition[] = [
  {
    roleKey: ROLE_KEYS.workspaceAdmin,
    name: 'Workspace Admin',
    actionCodes: ALL_ACTION_CODES,
  },
  {
    roleKey: ROLE_KEYS.reviewerApprover,
    name: 'Reviewer / Approver',
    actionCodes: [
      'document.view',
      'search.run',
      'history.view',
      'field.correct',
      'finding.close',
      'document.publish',
      'document.archive',
    ],
  },
  {
    roleKey: ROLE_KEYS.workspaceMember,
    name: 'Workspace Member',
    actionCodes: ['document.view', 'search.run', 'history.view', 'field.correct'],
  },
  {
    roleKey: ROLE_KEYS.auditor,
    name: 'Auditor',
    actionCodes: ['document.view', 'history.view'],
  },
  {
    roleKey: ROLE_KEYS.user,
    name: 'User',
    actionCodes: ['document.view', 'search.run'],
  },
];

export const ENUM_VALUES = {
  membership_status: ['invited', 'active', 'suspended', 'deactivated'],
  document_visibility: ['normal', 'restricted'],
  version_control_approval_state: ['draft', 'approved', 'rejected'],
  finding_review_state: ['open', 'acknowledged', 'resolved', 'dismissed'],
  extracted_field_review_state: ['needs_review', 'corrected', 'confirmed'],
  output_claim_support_state: ['supported', 'partial', 'conflicting', 'insufficient'],
  derived_output_lifecycle: ['draft', 'generated', 'saved', 'archived'],
  finding_severity: ['low', 'medium', 'high', 'critical'],
  detection_rule_issue_kind: [
    'value_mismatch',
    'missing_value',
    'duplicate',
    'out_of_range',
    'stale',
  ],
  collection_document_association_state: ['proposed', 'confirmed', 'rejected'],
} as const satisfies Record<string, readonly string[]>;

export type EnumTypeName = keyof typeof ENUM_VALUES;

export const TABLE_COUNT = 28;
