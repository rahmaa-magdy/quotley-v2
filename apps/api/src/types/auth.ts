/**
Authentication Context interface
 */
export interface AuthContext {
  userId: string;
  workspaceId: string | null;
  memberId: string | null;
  roles: string[];
  roleIds: string[];
  actionCodes: string[];
  sessionId: string;
}
