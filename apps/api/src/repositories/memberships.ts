import { WorkspaceScope, type Queryable } from '@quotely/db';
import type { MembershipStatus } from '@quotely/db';

export interface ActiveMembership {
  memberId: string;
  workspaceId: string;
  userId: string;
  status: MembershipStatus;
}

export async function findActiveMembership(
  db: Queryable,
  workspaceId: string,
  userId: string,
): Promise<ActiveMembership | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  const row = await scope.one<{ id: string; workspace_id: string; user_id: string; status: MembershipStatus }>(
    `SELECT id, workspace_id, user_id, status
       FROM membership
      WHERE workspace_id = $ws AND user_id = $1 AND status = 'active'`,
    [userId],
  );
  if (!row) return null;
  return {
    memberId: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    status: row.status,
  };
}

export async function findMembership(
  db: Queryable,
  workspaceId: string,
  memberId: string,
): Promise<{ id: string; status: MembershipStatus } | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<{ id: string; status: MembershipStatus }>(
    `SELECT id, status FROM membership WHERE workspace_id = $ws AND id = $1`,
    [memberId],
  );
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  timezone: string;
  member_id: string;
  role_keys: string[];
}

export async function listWorkspacesForUser(
  db: Queryable,
  userId: string,
): Promise<WorkspaceSummary[]> {
  const { rows } = await db.query<WorkspaceSummary>(
    `SELECT w.id,
            w.name,
            w.timezone,
            m.id AS member_id,
            COALESCE(
              (SELECT array_agg(r.role_key ORDER BY r.role_key)
                 FROM member_role mr
                 JOIN workspace_role r ON r.workspace_id = mr.workspace_id AND r.id = mr.role_id
                WHERE mr.workspace_id = m.workspace_id AND mr.member_id = m.id),
              ARRAY[]::text[]
            ) AS role_keys
       FROM membership m
       JOIN workspace w ON w.id = m.workspace_id
      WHERE m.user_id = $1 AND m.status = 'active'
      ORDER BY w.name`,
    [userId],
  );
  return rows;
}

export interface MemberRoles {
  roleIds: string[];
  roleKeys: string[];
}

export async function listMemberRoles(
  db: Queryable,
  workspaceId: string,
  memberId: string,
): Promise<MemberRoles> {
  const scope = new WorkspaceScope(db, workspaceId);
  const rows = await scope.select<{ role_id: string; role_key: string }>(
    `SELECT r.id AS role_id, r.role_key
       FROM member_role mr
       JOIN workspace_role r ON r.workspace_id = mr.workspace_id AND r.id = mr.role_id
      WHERE mr.workspace_id = $ws AND mr.member_id = $1
      ORDER BY r.role_key`,
    [memberId],
  );
  return {
    roleIds: rows.map((row) => row.role_id),
    roleKeys: rows.map((row) => row.role_key),
  };
}
export async function listActionCodes(
  db: Queryable,
  workspaceId: string,
  memberId: string,
): Promise<string[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  const rows = await scope.select<{ action_code: string }>(
    `SELECT DISTINCT rp.action_code
       FROM member_role mr
       JOIN workspace_role r  ON r.workspace_id = mr.workspace_id AND r.id = mr.role_id
       JOIN role_permission rp ON rp.workspace_id = r.workspace_id AND rp.role_id = r.id
      WHERE mr.workspace_id = $ws AND mr.member_id = $1
      ORDER BY rp.action_code`,
    [memberId],
  );
  return rows.map((row) => row.action_code);
}

export async function setMemberStatus(
  db: Queryable,
  workspaceId: string,
  memberId: string,
  status: MembershipStatus,
): Promise<{ id: string; status: MembershipStatus } | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<{ id: string; status: MembershipStatus }>(
    `UPDATE membership
        SET status = $1::membership_status,
            deactivated_at = CASE WHEN $1::membership_status = 'deactivated' THEN now() ELSE NULL END
      WHERE workspace_id = $ws AND id = $2
      RETURNING id, status`,
    [status, memberId],
  );
}
