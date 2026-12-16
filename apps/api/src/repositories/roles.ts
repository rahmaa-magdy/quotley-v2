import { WorkspaceScope, type Queryable } from '@quotely/db';

export interface RoleRow {
  id: string;
  role_key: string;
  name: string;
  action_codes: string[];
}

export async function listRoles(db: Queryable, workspaceId: string): Promise<RoleRow[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.select<RoleRow>(
    `SELECT r.id,
            r.role_key,
            r.name,
            COALESCE(
              (SELECT array_agg(p.action_code ORDER BY p.action_code)
                 FROM role_permission p
                WHERE p.workspace_id = r.workspace_id AND p.role_id = r.id),
              ARRAY[]::text[]
            ) AS action_codes
       FROM workspace_role r
      WHERE r.workspace_id = $ws
      ORDER BY r.role_key`,
  );
}

export async function findRole(
  db: Queryable,
  workspaceId: string,
  roleId: string,
): Promise<RoleRow | null> {
  const scope = new WorkspaceScope(db, workspaceId);
  return scope.one<RoleRow>(
    `SELECT r.id,
            r.role_key,
            r.name,
            COALESCE(
              (SELECT array_agg(p.action_code ORDER BY p.action_code)
                 FROM role_permission p
                WHERE p.workspace_id = r.workspace_id AND p.role_id = r.id),
              ARRAY[]::text[]
            ) AS action_codes
       FROM workspace_role r
      WHERE r.workspace_id = $ws AND r.id = $1`,
    [roleId],
  );
}

export async function createRole(
  db: Queryable,
  workspaceId: string,
  role: { id: string; roleKey: string; name: string; actionCodes: string[] },
): Promise<RoleRow> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(
    `INSERT INTO workspace_role (workspace_id, id, role_key, name)
     VALUES ($ws, $1, $2, $3)`,
    [role.id, role.roleKey, role.name],
  );
  await replaceRolePermissions(db, workspaceId, role.id, role.actionCodes);
  const created = await findRole(db, workspaceId, role.id);
  return created as RoleRow;
}

export async function replaceRolePermissions(
  db: Queryable,
  workspaceId: string,
  roleId: string,
  actionCodes: string[],
): Promise<string[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(`DELETE FROM role_permission WHERE workspace_id = $ws AND role_id = $1`, [
    roleId,
  ]);

  const unique = [...new Set(actionCodes)];
  for (const code of unique) {
    await scope.execute(
      `INSERT INTO role_permission (workspace_id, role_id, action_code)
       VALUES ($ws, $1, $2)`,
      [roleId, code],
    );
  }
  return unique.sort();
}

export async function listRoleActionCodes(
  db: Queryable,
  workspaceId: string,
  roleId: string,
): Promise<string[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  const rows = await scope.select<{ action_code: string }>(
    `SELECT action_code FROM role_permission
      WHERE workspace_id = $ws AND role_id = $1
      ORDER BY action_code`,
    [roleId],
  );
  return rows.map((row) => row.action_code);
}

export async function setMemberRoles(
  db: Queryable,
  workspaceId: string,
  memberId: string,
  roleIds: string[],
): Promise<string[]> {
  const scope = new WorkspaceScope(db, workspaceId);
  await scope.execute(`DELETE FROM member_role WHERE workspace_id = $ws AND member_id = $1`, [
    memberId,
  ]);

  const unique = [...new Set(roleIds)];
  for (const roleId of unique) {
    await scope.execute(
      `INSERT INTO member_role (workspace_id, member_id, role_id) VALUES ($ws, $1, $2)`,
      [memberId, roleId],
    );
  }
  return unique;
}
