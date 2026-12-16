import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import {
  ALL_ACTION_CODES,
  ENUM_VALUES,
  ROLE_KEYS,
  ROLE_MATRIX,
  TABLE_COUNT,
} from './constants.js';

export const SEED_IDS = {
  workspace: '00000000-0000-4000-8000-000000000001',
  users: {
    admin: '00000000-0000-4000-8000-000000000101',
    member: '00000000-0000-4000-8000-000000000102',
  },
  memberships: {
    admin: '00000000-0000-4000-8000-000000000201',
    member: '00000000-0000-4000-8000-000000000202',
  },
  roles: {
    workspaceAdmin: '00000000-0000-4000-8000-000000000301',
    reviewerApprover: '00000000-0000-4000-8000-000000000302',
    workspaceMember: '00000000-0000-4000-8000-000000000303',
    auditor: '00000000-0000-4000-8000-000000000304',
    user: '00000000-0000-4000-8000-000000000305',
  },
  documentType: '00000000-0000-4000-8000-000000000401',
  typeProfile: '00000000-0000-4000-8000-000000000501',
} as const;

const ROLE_ID_BY_KEY: Record<string, string> = {
  [ROLE_KEYS.workspaceAdmin]: SEED_IDS.roles.workspaceAdmin,
  [ROLE_KEYS.reviewerApprover]: SEED_IDS.roles.reviewerApprover,
  [ROLE_KEYS.workspaceMember]: SEED_IDS.roles.workspaceMember,
  [ROLE_KEYS.auditor]: SEED_IDS.roles.auditor,
  [ROLE_KEYS.user]: SEED_IDS.roles.user,
};
const SEED_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$CleX8A2UT1xyW/dOOJ0bSQ$nxDEblDVzgVea9Fn9hH2lnu1Vy9MAse8m7mnOiSId6I';

export interface SeedReport {
  workspace_id: string;
  roles: number;
  admin_action_codes: number;
  role_action_codes: Record<string, string[]>;
}

/** Fails loudly if a type is missing, or holds a value the decision did not list. */
export async function assertEnumValues(client: Client): Promise<void> {
  const names = Object.keys(ENUM_VALUES);
  const { rows } = await client.query<{ typname: string; labels: string[] }>(
    `SELECT t.typname, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
       FROM pg_type t
       JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname = ANY($1::text[])
      GROUP BY t.typname`,
    [names],
  );

  const found = new Map(rows.map((row) => [row.typname, row.labels]));
  const problems: string[] = [];

  for (const name of names) {
    const expected = ENUM_VALUES[name as keyof typeof ENUM_VALUES];
    const actual = found.get(name);
    if (!actual) {
      problems.push(`enum ${name} is missing entirely`);
      continue;
    }
    if (actual.length !== expected.length || actual.some((label, index) => label !== expected[index])) {
      problems.push(
        `enum ${name} holds [${actual.join(', ')}] but should hold [${expected.join(', ')}]`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(`Enum check failed, the seed did nothing:\n  - ${problems.join('\n  - ')}`);
  }
}

async function seedRows(client: Client): Promise<void> {
  await client.query(
    `INSERT INTO workspace (id, name, timezone)
     VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, timezone = EXCLUDED.timezone`,
    [SEED_IDS.workspace, 'Quotely Demo Workspace', 'Africa/Cairo'],
  );

  const users = [
    {
      id: SEED_IDS.users.admin,
      email: 'admin@quotely.local',
      displayName: 'Rahma Admin',
    },
    {
      id: SEED_IDS.users.member,
      email: 'member@quotely.local',
      displayName: 'Rahma Member',
    },
  ];

  for (const user of users) {
    await client.query(
      `INSERT INTO user_account (id, auth_subject, email, display_name, status, password_hash)
       VALUES ($1, $2, $3, $4, 'active', $5)
       ON CONFLICT (id) DO UPDATE
         SET auth_subject = EXCLUDED.auth_subject,
             email = EXCLUDED.email,
             display_name = EXCLUDED.display_name,
             status = EXCLUDED.status,
             password_hash = EXCLUDED.password_hash`,
      [user.id, `local:${user.id}`, user.email, user.displayName, SEED_PASSWORD_HASH],
    );
  }

  const memberships = [
    { id: SEED_IDS.memberships.admin, userId: SEED_IDS.users.admin, department: 'administration' },
    { id: SEED_IDS.memberships.member, userId: SEED_IDS.users.member, department: 'operations' },
  ];

  for (const membership of memberships) {
    await client.query(
      `INSERT INTO membership (workspace_id, id, user_id, department_key, status, joined_at)
       VALUES ($1, $2, $3, $4, 'active', now())
       ON CONFLICT (workspace_id, id) DO UPDATE
         SET user_id = EXCLUDED.user_id,
             department_key = EXCLUDED.department_key,
             status = EXCLUDED.status,
             joined_at = COALESCE(membership.joined_at, EXCLUDED.joined_at),
             deactivated_at = NULL`,
      [SEED_IDS.workspace, membership.id, membership.userId, membership.department],
    );
  }

  for (const role of ROLE_MATRIX) {
    const roleId = ROLE_ID_BY_KEY[role.roleKey];
    if (!roleId) {
      throw new Error(`No seed id for role ${role.roleKey}`);
    }
    await client.query(
      `INSERT INTO workspace_role (workspace_id, id, role_key, name)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, id) DO UPDATE
         SET role_key = EXCLUDED.role_key, name = EXCLUDED.name`,
      [SEED_IDS.workspace, roleId, role.roleKey, role.name],
    );
  }
  await client.query(
    'DELETE FROM role_permission WHERE workspace_id = $1 AND role_id = ANY($2::uuid[])',
    [SEED_IDS.workspace, Object.values(ROLE_ID_BY_KEY)],
  );

  for (const role of ROLE_MATRIX) {
    const roleId = ROLE_ID_BY_KEY[role.roleKey];
    for (const actionCode of role.actionCodes) {
      await client.query(
        `INSERT INTO role_permission (workspace_id, role_id, action_code)
         VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, role_id, action_code) DO NOTHING`,
        [SEED_IDS.workspace, roleId, actionCode],
      );
    }
  }

  await client.query(
    `INSERT INTO member_role (workspace_id, member_id, role_id)
     VALUES ($1, $2, $3), ($1, $4, $5)
     ON CONFLICT (workspace_id, member_id, role_id) DO NOTHING`,
    [
      SEED_IDS.workspace,
      SEED_IDS.memberships.admin,
      SEED_IDS.roles.workspaceAdmin,
      SEED_IDS.memberships.member,
      SEED_IDS.roles.workspaceMember,
    ],
  );

  await client.query(
    `INSERT INTO document_type (workspace_id, id, type_key, name)
     VALUES ($1, $2, 'invoice', 'Invoice')
     ON CONFLICT (workspace_id, id) DO UPDATE
       SET type_key = EXCLUDED.type_key, name = EXCLUDED.name`,
    [SEED_IDS.workspace, SEED_IDS.documentType],
  );

  const fieldSchema = {
    fields: [
      { key: 'vendor_name', label: 'Vendor', type: 'text', required: true },
      { key: 'invoice_number', label: 'Invoice number', type: 'text', required: true },
      { key: 'issue_date', label: 'Issue date', type: 'date', required: true },
      { key: 'total_amount', label: 'Total', type: 'number', unit: 'currency', required: true },
    ],
  };

  await client.query(
    `INSERT INTO type_profile (workspace_id, id, type_id, revision_no, field_schema)
     VALUES ($1, $2, $3, 1, $4::jsonb)
     ON CONFLICT (workspace_id, id) DO UPDATE
       SET type_id = EXCLUDED.type_id,
           revision_no = EXCLUDED.revision_no,
           field_schema = EXCLUDED.field_schema`,
    [SEED_IDS.workspace, SEED_IDS.typeProfile, SEED_IDS.documentType, JSON.stringify(fieldSchema)],
  );
}
export async function verifySeed(client: Client): Promise<SeedReport> {
  const roleCount = await client.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM workspace_role WHERE workspace_id = $1',
    [SEED_IDS.workspace],
  );

  const permissions = await client.query<{ role_key: string; action_code: string }>(
    `SELECT r.role_key, p.action_code
       FROM role_permission p
       JOIN workspace_role r ON r.workspace_id = p.workspace_id AND r.id = p.role_id
      WHERE p.workspace_id = $1
      ORDER BY r.role_key, p.action_code`,
    [SEED_IDS.workspace],
  );

  const byRole = new Map<string, string[]>();
  for (const row of permissions.rows) {
    const list = byRole.get(row.role_key) ?? [];
    list.push(row.action_code);
    byRole.set(row.role_key, list);
  }

  const problems: string[] = [];
  const roles = Number.parseInt(roleCount.rows[0]?.count ?? '0', 10);

  if (roles !== ROLE_MATRIX.length) {
    problems.push(`expected ${ROLE_MATRIX.length} roles, found ${roles}`);
  }

  const adminCodes = byRole.get(ROLE_KEYS.workspaceAdmin) ?? [];
  const distinctAdmin = new Set(adminCodes);
  if (distinctAdmin.size !== ALL_ACTION_CODES.length) {
    problems.push(
      `expected ${ALL_ACTION_CODES.length} action codes on Workspace Admin, found ${distinctAdmin.size}`,
    );
  }
  for (const code of ALL_ACTION_CODES) {
    if (!distinctAdmin.has(code)) {
      problems.push(`Workspace Admin is missing ${code}`);
    }
  }

  for (const role of ROLE_MATRIX) {
    if (role.roleKey === ROLE_KEYS.workspaceAdmin) continue;
    const actual = [...(byRole.get(role.roleKey) ?? [])].sort();
    const expected = [...role.actionCodes].sort();
    if (actual.length !== expected.length || actual.some((code, index) => code !== expected[index])) {
      problems.push(
        `${role.name} holds [${actual.join(', ')}] but the matrix says [${expected.join(', ')}]`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(`Seed check failed, nothing was written:\n  - ${problems.join('\n  - ')}`);
  }

  return {
    workspace_id: SEED_IDS.workspace,
    roles,
    admin_action_codes: distinctAdmin.size,
    role_action_codes: Object.fromEntries(byRole),
  };
}

export async function seed(client: Client): Promise<SeedReport> {
  await client.query('BEGIN');
  try {
    await assertEnumValues(client);
    await seedRows(client);
    const report = await verifySeed(client);
    await client.query('COMMIT');
    return report;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL is required and was not set');
    process.exit(1);
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const report = await seed(client);
    console.log('Seed complete.');
    console.log(`  workspace:          ${report.workspace_id}`);
    console.log(`  roles:              ${report.roles}`);
    console.log(`  admin action codes: ${report.admin_action_codes} of ${ALL_ACTION_CODES.length}`);
    for (const role of ROLE_MATRIX) {
      const codes = report.role_action_codes[role.roleKey] ?? [];
      console.log(`  ${role.name.padEnd(18)} ${String(codes.length).padStart(2)} codes`);
    }
    console.log(`  tables in schema:   ${TABLE_COUNT}`);
  } finally {
    await client.end();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === `file://${path.resolve(process.argv[1])}`;

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
