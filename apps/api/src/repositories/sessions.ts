import type { Queryable } from '@quotely/db';

export interface SessionRow {
  id: string;
  user_id: string;
  family_id: string;
  refresh_token_hash: string;
  issued_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
  replaced_by: string | null;
}

const COLUMNS =
  'id, user_id, family_id, refresh_token_hash, issued_at, expires_at, revoked_at, revoked_reason, replaced_by';

export interface NewSession {
  id: string;
  userId: string;
  familyId: string;
  refreshTokenHash: string;
  expiresAt: Date;
  userAgent?: string | null;
  ipAddress?: string | null;
}

export async function createSession(db: Queryable, session: NewSession): Promise<SessionRow> {
  const { rows } = await db.query<SessionRow>(
    `INSERT INTO auth_session
       (id, user_id, family_id, refresh_token_hash, expires_at, user_agent, ip_address)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLUMNS}`,
    [
      session.id,
      session.userId,
      session.familyId,
      session.refreshTokenHash,
      session.expiresAt,
      session.userAgent ?? null,
      session.ipAddress ?? null,
    ],
  );
  return rows[0] as SessionRow;
}

export async function findSessionByTokenHash(
  db: Queryable,
  refreshTokenHash: string,
): Promise<SessionRow | null> {
  const { rows } = await db.query<SessionRow>(
    `SELECT ${COLUMNS} FROM auth_session WHERE refresh_token_hash = $1`,
    [refreshTokenHash],
  );
  return rows[0] ?? null;
}

export async function markRotated(
  db: Queryable,
  oldSessionId: string,
  newSessionId: string,
): Promise<void> {
  await db.query(
    `UPDATE auth_session
        SET revoked_at = now(), revoked_reason = 'rotated', replaced_by = $2
      WHERE id = $1 AND revoked_at IS NULL`,
    [oldSessionId, newSessionId],
  );
}

export async function revokeFamily(
  db: Queryable,
  familyId: string,
  reason: string,
): Promise<number> {
  const result = await db.query(
    `UPDATE auth_session
        SET revoked_at = now(), revoked_reason = $2
      WHERE family_id = $1 AND revoked_at IS NULL`,
    [familyId, reason],
  );
  return result.rowCount ?? 0;
}

export async function isSessionLive(db: Queryable, sessionId: string): Promise<boolean> {
  const { rows } = await db.query<{ live: boolean }>(
    `SELECT (revoked_at IS NULL AND expires_at > now()) AS live FROM auth_session WHERE id = $1`,
    [sessionId],
  );
  return rows[0]?.live === true;
}
