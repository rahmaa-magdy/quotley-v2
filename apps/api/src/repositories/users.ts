import type { Queryable } from '@quotely/db';

export interface UserRow {
  id: string;
  auth_subject: string;
  email: string;
  display_name: string;
  status: string;
  password_hash: string | null;
  created_at: Date;
}
/** manage users in database */

const COLUMNS = 'id, auth_subject, email, display_name, status, password_hash, created_at';

export async function findUserByEmail(db: Queryable, email: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(
    `SELECT ${COLUMNS} FROM user_account WHERE lower(email) = lower($1)`,
    [email],
  );
  return rows[0] ?? null;
}

export async function findUserById(db: Queryable, id: string): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>(`SELECT ${COLUMNS} FROM user_account WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export interface NewUser {
  id: string;
  authSubject: string;
  email: string;
  displayName: string;
  passwordHash: string;
}

export async function createUser(db: Queryable, user: NewUser): Promise<UserRow> {
  const { rows } = await db.query<UserRow>(
    `INSERT INTO user_account (id, auth_subject, email, display_name, status, password_hash)
     VALUES ($1, $2, $3, $4, 'active', $5)
     RETURNING ${COLUMNS}`,
    [user.id, user.authSubject, user.email, user.displayName, user.passwordHash],
  );
  return rows[0] as UserRow;
}
