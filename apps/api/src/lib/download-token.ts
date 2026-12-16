import { createHmac, timingSafeEqual } from 'node:crypto';

/**
Secure Download Tokens to make it have a Secret Key to deny maniopulation
 */

export interface DownloadClaim {
  workspaceId: string;
  documentId: string;
  versionId: string;
  expiresAt: number;
}

function payloadOf(claim: DownloadClaim): string {
  return [claim.workspaceId, claim.documentId, claim.versionId, claim.expiresAt].join(':');
}

export function signDownload(secret: string, claim: DownloadClaim): string {
  const signature = createHmac('sha256', secret).update(payloadOf(claim)).digest('base64url');
  const body = Buffer.from(payloadOf(claim), 'utf8').toString('base64url');
  return `${body}.${signature}`;
}

export function verifyDownload(secret: string, token: string, now = Date.now()): DownloadClaim | null {
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;

  let payload: string;
  try {
    payload = Buffer.from(body, 'base64url').toString('utf8');
  } catch {
    return null;
  }

  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const given = Buffer.from(signature, 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;

  const [workspaceId, documentId, versionId, expiresAt] = payload.split(':');
  if (!workspaceId || !documentId || !versionId || !expiresAt) return null;
  const expiry = Number(expiresAt);
  if (!Number.isFinite(expiry) || expiry <= now) return null;

  return { workspaceId, documentId, versionId, expiresAt: expiry };
}
