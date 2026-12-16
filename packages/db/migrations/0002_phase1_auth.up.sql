
CREATE TABLE auth_session (
  id                 uuid PRIMARY KEY,
  user_id            uuid NOT NULL REFERENCES user_account (id),
  family_id          uuid NOT NULL,
  refresh_token_hash text NOT NULL UNIQUE,
  issued_at          timestamptz NOT NULL DEFAULT now(),
  expires_at         timestamptz NOT NULL,
  revoked_at         timestamptz,
  revoked_reason     text,
  replaced_by        uuid,
  user_agent         text,
  ip_address         text
);

CREATE INDEX auth_session_user_idx ON auth_session (user_id);
CREATE INDEX auth_session_family_idx ON auth_session (family_id);

ALTER TABLE role_permission
  ADD CONSTRAINT role_permission_action_code_check CHECK (
    action_code IN (
      
      'workspace.manage',
      'member.manage',
      'role.manage',
      'document.grant',
     
      'document.view',
      'collection.manage',
      'type.manage',
     
      'document.upload',
      'field.correct',
      'search.run',
    
      'detection.run',
      'finding.close',
      
      'output.generate',
      
      'history.view',
      'document.publish',
      'document.archive'
    )
  );
