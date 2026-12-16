/**
 * Phase 1 against a real Postgres and the real HTTP stack.
 *
 *   TEST_DATABASE_URL=postgres://quotely:quotely@localhost:5432/quotely_test npm test
 *
 * Skipped when no database is configured.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { runDown, runUp, seed, SEED_IDS } from '@quotely/db';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { validEnv } from './env.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const SEED_PASSWORD = 'Quotely-dev-2026!';
const ADMIN_EMAIL = 'admin@quotely.local';
const MEMBER_EMAIL = 'member@quotely.local';

const SECOND_WORKSPACE = '00000000-0000-4000-8000-000000000801';
const OTHER_USER = '00000000-0000-4000-8000-000000000802';
const OTHER_MEMBER = '00000000-0000-4000-8000-000000000803';
const OTHER_ROLE = '00000000-0000-4000-8000-000000000804';
const FOREIGN_DOCUMENT = '00000000-0000-4000-8000-000000000805';
const OTHER_DOCUMENT_TYPE = '00000000-0000-4000-8000-000000000808';
const RESTRICTED_DOCUMENT = '00000000-0000-4000-8000-000000000806';
const NORMAL_DOCUMENT = '00000000-0000-4000-8000-000000000807';

interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

describeWithDatabase('phase 1: auth, workspace context and permissions', () => {
  let client: Client;
  let app: FastifyInstance;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    await runDown(client, 10).catch(() => []);
    await runUp(client);
    await seed(client);

    // A second workspace, so tenant isolation has something to isolate.
    await client.query(
      `INSERT INTO workspace (id, name, timezone) VALUES ($1, 'Other Workspace', 'UTC')`,
      [SECOND_WORKSPACE],
    );
    await client.query(
      `INSERT INTO user_account (id, auth_subject, email, display_name, status)
       VALUES ($1, 'local:other', 'other@quotely.local', 'Other User', 'active')`,
      [OTHER_USER],
    );
    await client.query(
      `INSERT INTO membership (workspace_id, id, user_id, status, joined_at)
       VALUES ($1, $2, $3, 'active', now())`,
      [SECOND_WORKSPACE, OTHER_MEMBER, OTHER_USER],
    );
    await client.query(
      `INSERT INTO workspace_role (workspace_id, id, role_key, name)
       VALUES ($1, $2, 'workspace_admin', 'Workspace Admin')`,
      [SECOND_WORKSPACE, OTHER_ROLE],
    );
    await client.query(
      `INSERT INTO member_role (workspace_id, member_id, role_id) VALUES ($1, $2, $3)`,
      [SECOND_WORKSPACE, OTHER_MEMBER, OTHER_ROLE],
    );

    // Documents live in the seeded workspace. Phase 2 creates them through the
    // API; here they are fixtures for the access resolver.
    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Restricted contract', 'restricted', $4),
              ($1, $5, $3, 'Normal invoice', 'normal', $4)`,
      [
        SEED_IDS.workspace,
        RESTRICTED_DOCUMENT,
        SEED_IDS.documentType,
        SEED_IDS.memberships.admin,
        NORMAL_DOCUMENT,
      ],
    );
    await client.query(
      `INSERT INTO document_type (workspace_id, id, type_key, name)
       VALUES ($1, $2, 'contract', 'Contract')`,
      [SECOND_WORKSPACE, OTHER_DOCUMENT_TYPE],
    );
    await client.query(
      `INSERT INTO document (workspace_id, id, type_id, title, visibility, created_by)
       VALUES ($1, $2, $3, 'Another tenant contract', 'normal', $4)`,
      [SECOND_WORKSPACE, FOREIGN_DOCUMENT, OTHER_DOCUMENT_TYPE, OTHER_MEMBER],
    );

    app = await buildApp({
      config: loadConfig(validEnv({ DATABASE_URL: databaseUrl })),
      logger: false,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await client?.end();
  });

  function decodePayload(token: string): Record<string, unknown> {
    const part = token.split('.')[1] as string;
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  }

  async function login(email: string, password = SEED_PASSWORD): Promise<TokenPair> {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email, password },
    });
    expect(response.statusCode).toBe(200);
    return response.json() as TokenPair;
  }

  function withWorkspace(token: string, workspaceId = SEED_IDS.workspace): Record<string, string> {
    return { authorization: `Bearer ${token}`, 'x-workspace-id': workspaceId };
  }

  it('registers a user without ever returning the hash', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: 'new@quotely.local', password: 'a-good-password', display_name: 'New Person' },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as Record<string, unknown>;
    expect(body.email).toBe('new@quotely.local');
    expect(body).not.toHaveProperty('password_hash');
    expect(response.body).not.toContain('argon2');
    expect(response.body).not.toContain('$argon2');

    const stored = await client.query<{ auth_subject: string; password_hash: string }>(
      `SELECT auth_subject, password_hash FROM user_account WHERE email = 'new@quotely.local'`,
    );
    expect(stored.rows[0]?.auth_subject).toBe(`local:${body.user_id}`);
    expect(stored.rows[0]?.password_hash.startsWith('$argon2id$')).toBe(true);
  });

  it('refuses a second registration on the same email', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: 'new@quotely.local', password: 'another-password', display_name: 'Clone' },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'email_taken' });
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const wrongPassword = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: ADMIN_EMAIL, password: 'not-the-password' },
    });
    const unknownEmail = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { email: 'nobody@quotely.local', password: 'not-the-password' },
    });

    expect(wrongPassword.statusCode).toBe(401);
    expect(unknownEmail.statusCode).toBe(401);
    // Same code and same message: the response gives nothing away about
    // whether the email exists. The request id differs by design.
    const withoutRequestId = (body: unknown) => {
      const { code, message } = body as { code: string; message: string };
      return { code, message };
    };
    expect(withoutRequestId(wrongPassword.json())).toEqual(withoutRequestId(unknownEmail.json()));
    expect(wrongPassword.json()).toMatchObject({ code: 'invalid_credentials' });
  });

  it('puts only the user id and the session id in the access token', async () => {
    const pair = await login(ADMIN_EMAIL);
    const payload = decodePayload(pair.access_token);

    expect(typeof payload.sub).toBe('string');
    expect(typeof payload.sid).toBe('string');
    expect(payload).not.toHaveProperty('workspace_id');
    expect(payload).not.toHaveProperty('role');
    expect(payload).not.toHaveProperty('roles');
    expect(JSON.stringify(payload)).not.toContain('workspace');
    expect(pair.token_type).toBe('Bearer');
    expect(pair.expires_in).toBe(900);
  });

  it('rotates the refresh token and kills the family when a spent one comes back', async () => {
    const first = await login(ADMIN_EMAIL);

    const refreshed = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refresh_token: first.refresh_token },
    });
    expect(refreshed.statusCode).toBe(200);
    const second = refreshed.json() as TokenPair;
    expect(second.refresh_token).not.toBe(first.refresh_token);

    // The spent token is refused, and refusing it revokes the whole family.
    const replay = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refresh_token: first.refresh_token },
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ code: 'invalid_refresh_token' });

    const afterReplay = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refresh_token: second.refresh_token },
    });
    expect(afterReplay.statusCode).toBe(401);
  });

  it('ends the session on logout, for both tokens', async () => {
    const pair = await login(MEMBER_EMAIL);

    const logout = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      payload: { refresh_token: pair.refresh_token },
    });
    expect(logout.statusCode).toBe(204);

    const refreshAfter = await app.inject({
      method: 'POST',
      url: '/auth/refresh',
      payload: { refresh_token: pair.refresh_token },
    });
    expect(refreshAfter.statusCode).toBe(401);

    const accessAfter = await app.inject({
      method: 'GET',
      url: '/me/workspaces',
      headers: { authorization: `Bearer ${pair.access_token}` },
    });
    expect(accessAfter.statusCode).toBe(401);
  });

  it('lists only workspaces with an active membership', async () => {
    const pair = await login(MEMBER_EMAIL);
    const response = await app.inject({
      method: 'GET',
      url: '/me/workspaces',
      headers: { authorization: `Bearer ${pair.access_token}` },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { workspaces: { id: string; roles: string[] }[] };
    expect(body.workspaces.map((workspace) => workspace.id)).toEqual([SEED_IDS.workspace]);
    expect(body.workspaces[0]?.roles).toContain('workspace_member');
  });

  it('refuses a workspace the caller is not an active member of', async () => {
    const pair = await login(MEMBER_EMAIL);
    const response = await app.inject({
      method: 'PUT',
      url: `/roles/${OTHER_ROLE}/permissions`,
      headers: withWorkspace(pair.access_token, SECOND_WORKSPACE),
      payload: { action_codes: ['document.view'] },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'forbidden' });
  });

  it('needs a workspace named on the request', async () => {
    const pair = await login(MEMBER_EMAIL);
    const response = await app.inject({
      method: 'GET',
      url: `/documents/${NORMAL_DOCUMENT}`,
      headers: { authorization: `Bearer ${pair.access_token}` },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'workspace_required' });
  });

  it('answers a cross-tenant document id like a missing one', async () => {
    const pair = await login(MEMBER_EMAIL);
    const response = await app.inject({
      method: 'GET',
      url: `/documents/${FOREIGN_DOCUMENT}`,
      headers: withWorkspace(pair.access_token, SEED_IDS.workspace),
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: 'not_found' });
  });

  it('refuses an action the member does not hold, and allows it once the role has it', async () => {
    const pair = await login(MEMBER_EMAIL);

    const denied = await app.inject({
      method: 'PUT',
      url: `/roles/${SEED_IDS.roles.workspaceMember}/permissions`,
      headers: withWorkspace(pair.access_token),
      payload: { action_codes: ['document.view'] },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ code: 'forbidden' });

    // Give the member's role role.manage through the admin, with no deploy.
    const admin = await login(ADMIN_EMAIL);
    const granted = await app.inject({
      method: 'PUT',
      url: `/roles/${SEED_IDS.roles.workspaceMember}/permissions`,
      headers: withWorkspace(admin.access_token),
      payload: {
        action_codes: ['document.view', 'search.run', 'history.view', 'field.correct', 'role.manage'],
      },
    });
    expect(granted.statusCode).toBe(200);

    const allowed = await app.inject({
      method: 'PUT',
      url: `/roles/${SEED_IDS.roles.workspaceMember}/permissions`,
      headers: withWorkspace(pair.access_token),
      payload: {
        action_codes: ['document.view', 'search.run', 'history.view', 'field.correct', 'role.manage'],
      },
    });
    expect(allowed.statusCode).toBe(200);

    // Put the seeded matrix back so later tests see the real one.
    await app.inject({
      method: 'PUT',
      url: `/roles/${SEED_IDS.roles.workspaceMember}/permissions`,
      headers: withWorkspace(admin.access_token),
      payload: { action_codes: ['document.view', 'search.run', 'history.view', 'field.correct'] },
    });
  });

  it('lets the database refuse an action code outside the sixteen', async () => {
    const admin = await login(ADMIN_EMAIL);
    const response = await app.inject({
      method: 'PUT',
      url: `/roles/${SEED_IDS.roles.workspaceMember}/permissions`,
      headers: withWorkspace(admin.access_token),
      payload: { action_codes: ['document.view', 'document.destroy'] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'unknown_action_code' });
  });

  it('gives a member holding two roles the union of their permissions', async () => {
    const admin = await login(ADMIN_EMAIL);

    const assigned = await app.inject({
      method: 'PUT',
      url: `/members/${SEED_IDS.memberships.member}/roles`,
      headers: withWorkspace(admin.access_token),
      payload: {
        role_ids: [SEED_IDS.roles.workspaceMember, SEED_IDS.roles.reviewerApprover],
      },
    });
    expect(assigned.statusCode).toBe(200);
    const body = assigned.json() as { action_codes: string[] };

    // Reviewer / Approver holds all four of the member's codes, so the union is seven.
    expect(body.action_codes).toHaveLength(7);
    expect(body.action_codes).toContain('field.correct');
    expect(body.action_codes).toContain('document.publish');
    expect(body.action_codes).not.toContain('role.manage');
  });

  it('suspends a member instead of deleting them, and records it', async () => {
    const admin = await login(ADMIN_EMAIL);
    const member = await login(MEMBER_EMAIL);

    const response = await app.inject({
      method: 'PATCH',
      url: `/members/${SEED_IDS.memberships.member}`,
      headers: withWorkspace(admin.access_token),
      payload: { status: 'suspended' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'suspended' });

    const next = await app.inject({
      method: 'GET',
      url: `/documents/${NORMAL_DOCUMENT}`,
      headers: withWorkspace(member.access_token),
    });
    expect(next.statusCode).toBe(403);

    const audit = await client.query<{ event_key: string; actor_member_id: string; details: unknown }>(
      `SELECT event_key, actor_member_id, details FROM audit_event
        WHERE workspace_id = $1 AND event_key = 'membership.status_changed'
        ORDER BY occurred_at DESC LIMIT 1`,
      [SEED_IDS.workspace],
    );
    expect(audit.rows[0]?.event_key).toBe('membership.status_changed');
    expect(audit.rows[0]?.actor_member_id).toBe(SEED_IDS.memberships.admin);
    expect(audit.rows[0]?.details).toMatchObject({ to: 'suspended' });

    const stillThere = await client.query(
      `SELECT id, status FROM membership WHERE workspace_id = $1 AND id = $2`,
      [SEED_IDS.workspace, SEED_IDS.memberships.member],
    );
    expect(stillThere.rowCount).toBe(1);

    // Reactivate for the rest of the run.
    await app.inject({
      method: 'PATCH',
      url: `/members/${SEED_IDS.memberships.member}`,
      headers: withWorkspace(admin.access_token),
      payload: { status: 'suspended' },
    });
    await client.query(
      `UPDATE membership SET status = 'active', deactivated_at = NULL
        WHERE workspace_id = $1 AND id = $2`,
      [SEED_IDS.workspace, SEED_IDS.memberships.member],
    );
  });

  it('hides a deactivated workspace from the switcher', async () => {
    const admin = await login(ADMIN_EMAIL);
    const member = await login(MEMBER_EMAIL);

    await app.inject({
      method: 'PATCH',
      url: `/members/${SEED_IDS.memberships.member}`,
      headers: withWorkspace(admin.access_token),
      payload: { status: 'deactivated' },
    });

    const list = await app.inject({
      method: 'GET',
      url: '/me/workspaces',
      headers: { authorization: `Bearer ${member.access_token}` },
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { workspaces: unknown[] }).workspaces).toHaveLength(0);

    await client.query(
      `UPDATE membership SET status = 'active', deactivated_at = NULL
        WHERE workspace_id = $1 AND id = $2`,
      [SEED_IDS.workspace, SEED_IDS.memberships.member],
    );
  });

  it('keeps a restricted document closed until a grant, then opens it, and records the grant', async () => {
    const admin = await login(ADMIN_EMAIL);
    const member = await login(MEMBER_EMAIL);

    const closed = await app.inject({
      method: 'GET',
      url: `/documents/${RESTRICTED_DOCUMENT}`,
      headers: withWorkspace(member.access_token),
    });
    expect(closed.statusCode).toBe(403);
    expect(closed.json()).toMatchObject({ code: 'forbidden' });

    const granted = await app.inject({
      method: 'POST',
      url: `/documents/${RESTRICTED_DOCUMENT}/grants`,
      headers: withWorkspace(admin.access_token),
      payload: { member_id: SEED_IDS.memberships.member },
    });
    expect(granted.statusCode).toBe(201);

    const open = await app.inject({
      method: 'GET',
      url: `/documents/${RESTRICTED_DOCUMENT}`,
      headers: withWorkspace(member.access_token),
    });
    expect(open.statusCode).toBe(200);
    expect(open.json()).toMatchObject({ access_reason: 'granted_to_member' });

    const audit = await client.query(
      `SELECT id FROM audit_event
        WHERE workspace_id = $1 AND event_key = 'document.grant_created' AND document_id = $2`,
      [SEED_IDS.workspace, RESTRICTED_DOCUMENT],
    );
    expect(audit.rowCount).toBe(1);
  });

  it('opens a restricted document to a role as well', async () => {
    const admin = await login(ADMIN_EMAIL);
    const member = await login(MEMBER_EMAIL);

    await client.query(`DELETE FROM document_grant WHERE workspace_id = $1 AND document_id = $2`, [
      SEED_IDS.workspace,
      RESTRICTED_DOCUMENT,
    ]);

    const granted = await app.inject({
      method: 'POST',
      url: `/documents/${RESTRICTED_DOCUMENT}/grants`,
      headers: withWorkspace(admin.access_token),
      payload: { role_id: SEED_IDS.roles.workspaceMember },
    });
    expect(granted.statusCode).toBe(201);

    const open = await app.inject({
      method: 'GET',
      url: `/documents/${RESTRICTED_DOCUMENT}`,
      headers: withWorkspace(member.access_token),
    });
    expect(open.statusCode).toBe(200);
    expect(open.json()).toMatchObject({ access_reason: 'granted_to_role' });
  });

  it('leaves a normal document readable by any active member', async () => {
    const member = await login(MEMBER_EMAIL);
    const response = await app.inject({
      method: 'GET',
      url: `/documents/${NORMAL_DOCUMENT}`,
      headers: withWorkspace(member.access_token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ access_reason: 'normal' });
  });

  it('creates a role behind role.manage and refuses a caller without it', async () => {
    const admin = await login(ADMIN_EMAIL);
    const member = await login(MEMBER_EMAIL);

    const denied = await app.inject({
      method: 'POST',
      url: `/workspaces/${SEED_IDS.workspace}/roles`,
      headers: withWorkspace(member.access_token),
      payload: { role_key: 'billing', name: 'Billing' },
    });
    expect(denied.statusCode).toBe(403);

    const created = await app.inject({
      method: 'POST',
      url: `/workspaces/${SEED_IDS.workspace}/roles`,
      headers: withWorkspace(admin.access_token),
      payload: { role_key: 'billing', name: 'Billing', action_codes: ['document.view'] },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ role_key: 'billing', action_codes: ['document.view'] });
  });
});
