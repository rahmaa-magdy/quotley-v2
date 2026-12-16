import type { FastifyInstance } from 'fastify';
import { authenticate } from '../plugins/authenticate.js';
import { requireAuth } from '../plugins/request-context.js';
import { listWorkspacesForUser } from '../repositories/memberships.js';

export async function meRoutes(app: FastifyInstance): Promise<void> {
  /**
Current User Workspace and the system is only show Active Memberships so 
if he's not active anymore he won't show in the list
   */
  app.get('/me/workspaces', { preHandler: [authenticate] }, async (request) => {
    const auth = requireAuth(request);
    const workspaces = await listWorkspacesForUser(app.db, auth.userId);
    return {
      workspaces: workspaces.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
        timezone: workspace.timezone,
        member_id: workspace.member_id,
        roles: workspace.role_keys,
      })),
    };
  });
}
