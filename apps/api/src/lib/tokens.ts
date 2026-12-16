import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { durationToSeconds } from './duration.js';

/**
 Authentication Tokens and sessions and verify the token and session id
 */

export interface AccessTokenClaims {
  userId: string;
  sessionId: string;
}

export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

export function newSessionId(): string {
  return randomUUID();
}

export class TokenService {
  private readonly secret: Uint8Array;
  readonly accessTtlSeconds: number;
  readonly refreshTtlSeconds: number;

  constructor(jwtSecret: string, accessTtl: string, refreshTtl: string) {
    this.secret = new TextEncoder().encode(jwtSecret);
    this.accessTtlSeconds = durationToSeconds(accessTtl);
    this.refreshTtlSeconds = durationToSeconds(refreshTtl);
  }

  async signAccessToken(claims: AccessTokenClaims): Promise<string> {
    return new SignJWT({ sid: claims.sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(claims.userId)
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + this.accessTtlSeconds)
      .setJti(randomUUID())
      .sign(this.secret);
  }

  async verifyAccessToken(token: string): Promise<AccessTokenClaims> {
    const { payload } = await jwtVerify(token, this.secret, { algorithms: ['HS256'] });
    const userId = payload.sub;
    const sessionId = payload.sid;
    if (typeof userId !== 'string' || typeof sessionId !== 'string') {
      throw new Error('access token is missing sub or sid');
    }
    return { userId, sessionId };
  }
}
