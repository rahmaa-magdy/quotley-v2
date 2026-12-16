ALTER TABLE role_permission DROP CONSTRAINT IF EXISTS role_permission_action_code_check;

DROP TABLE IF EXISTS auth_session;
