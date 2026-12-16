import { randomUUID } from 'node:crypto';
import type { Queryable } from '@quotely/db';
import { AppError } from '../lib/errors.js';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from '../lib/password.js';
import {
  hashRefreshToken,
  newRefreshToken,
  newSessionId,
  type TokenService,
} from '../lib/tokens.js';
import { withTransaction } from '../lib/transaction.js';
import type { Pool } from 'pg';
import * as sessions from '../repositories/sessions.js';
import * as users from '../repositories/users.js';

/** login cycle , sessions , and access tokens */
export interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

export interface RequestMeta {
  userAgent?: string | null;
  ipAddress?: string | null;
}

const INVALID_CREDENTIALS = 'Email or password is incorrect.';
const INVALID_REFRESH = 'This refresh token is no longer valid. Sign in again.';

export interface RegisterInput {
  email: string;
  password: string;
  displayName: string;
}

export interface RegisteredUser {
  user_id: string;
  email: string;
  display_name: string;
}

export async function register(db: Queryable, input: RegisterInput): Promise<RegisteredUser> {
  const email = input.email.trim().toLowerCase();
  const existing = await users.findUserByEmail(db, email);
  if (existing) {
    throw AppError.conflict('email_taken', 'That email is already registered.');
  }

  const id = randomUUID();
  const passwordHash = await hashPassword(input.password);

  try {
    const created = await users.createUser(db, {
      id,
      authSubject: `local:${id}`,
      email,
      displayName: input.displayName.trim(),
      passwordHash,
    });
    return { user_id: created.id, email: created.email, display_name: created.display_name };
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw AppError.conflict('email_taken', 'That email is already registered.');
    }
    throw error;
  }
}

async function issuePair(
  db: Queryable,
  tokens: TokenService,
  userId: string,
  familyId: string,
  meta: RequestMeta,
): Promise<TokenPair> {
  const sessionId = newSessionId();
  const refreshToken = newRefreshToken();
  const expiresAt = new Date(Date.now() + tokens.refreshTtlSeconds * 1000);

  await sessions.createSession(db, {
    id: sessionId,
    userId,
    familyId,
    refreshTokenHash: hashRefreshToken(refreshToken),
    expiresAt,
    userAgent: meta.userAgent ?? null,
    ipAddress: meta.ipAddress ?? null,
  });

  const accessToken = await tokens.signAccessToken({ userId, sessionId });

  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'Bearer',
    expires_in: tokens.accessTtlSeconds,
  };
}

export async function login(
  db: Queryable,
  tokens: TokenService,
  input: { email: string; password: string },
  meta: RequestMeta,
): Promise<TokenPair> {
  const email = input.email.trim().toLowerCase();
  const user = await users.findUserByEmail(db, email);
  const hash = user?.password_hash ?? DUMMY_PASSWORD_HASH;
  const passwordOk = await verifyPassword(hash, input.password);

  if (!user || !user.password_hash || !passwordOk || user.status !== 'active') {
    throw new AppError('invalid_credentials', INVALID_CREDENTIALS, 401);
  }

  const sessionId = newSessionId();
  return issuePair(db, tokens, user.id, sessionId, meta);
}

export async function refresh(
  pool: Pool,
  tokens: TokenService,
  refreshToken: string,
  meta: RequestMeta,
): Promise<TokenPair> {
  const session = await sessions.findSessionByTokenHash(pool, hashRefreshToken(refreshToken));

  if (!session) {
    throw new AppError('invalid_refresh_token', INVALID_REFRESH, 401);
  }

  if (session.revoked_at) {
    await sessions.revokeFamily(pool, session.family_id, 'reuse_detected');
    throw new AppError('invalid_refresh_token', INVALID_REFRESH, 401);
  }

  if (session.expires_at.getTime() <= Date.now()) {
    await sessions.revokeFamily(pool, session.family_id, 'expired');
    throw new AppError('invalid_refresh_token', INVALID_REFRESH, 401);
  }

  const user = await users.findUserById(pool, session.user_id);
  if (!user || user.status !== 'active') {
    await sessions.revokeFamily(pool, session.family_id, 'account_inactive');
    throw new AppError('invalid_refresh_token', INVALID_REFRESH, 401);
  }

  return withTransaction(pool, async (db) => {
    const pair = await issuePair(db, tokens, session.user_id, session.family_id, meta);
    const nextSession = await sessions.findSessionByTokenHash(
      db,
      hashRefreshToken(pair.refresh_token),
    );
    if (!nextSession) {
      throw new Error('the rotated session was not written');
    }
    await sessions.markRotated(db, session.id, nextSession.id);
    return pair;
  });
}

export async function logout(pool: Pool, refreshToken: string): Promise<void> {
  const session = await sessions.findSessionByTokenHash(pool, hashRefreshToken(refreshToken));
  if (!session) {
    return;
  }
  await sessions.revokeFamily(pool, session.family_id, 'logout');
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === '23505'
  );
}
