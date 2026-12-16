import type { Queryable } from '@quotely/db';
import type { AuthContext } from '../types/auth.js';
import * as documents from '../repositories/documents.js';

export type AccessReason = 'normal' | 'granted_to_member' | 'granted_to_role' | 'restricted';

export interface DocumentAccess {
  document: documents.DocumentRow;
  allowed: boolean;
  reason: AccessReason;
}

/**
Document Access Control that determine the user can read doc based on his membership, grant, doc type
 */
export async function resolveDocumentAccess(
  db: Queryable,
  auth: AuthContext,
  documentId: string,
): Promise<DocumentAccess | null> {
  if (!auth.workspaceId || !auth.memberId) {
    return null;
  }

  const document = await documents.findDocument(db, auth.workspaceId, documentId);
  if (!document) return null;

  if (document.visibility === 'normal') {
    return { document, allowed: true, reason: 'normal' };
  }

  const grants = await documents.listGrantsForDocument(db, auth.workspaceId, documentId);

  if (grants.some((grant) => grant.member_id === auth.memberId)) {
    return { document, allowed: true, reason: 'granted_to_member' };
  }
  if (grants.some((grant) => grant.role_id !== null && auth.roleIds.includes(grant.role_id))) {
    return { document, allowed: true, reason: 'granted_to_role' };
  }

  return { document, allowed: false, reason: 'restricted' };
}
