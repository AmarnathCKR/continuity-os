-- Up Migration

-- Results of requests that carry an Idempotency-Key, so a retry returns the first result instead of
-- repeating the change (ADR-0004, section 8). A key belongs to one member of one organization.
CREATE TABLE continuityos.idempotency_keys (
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  operation text NOT NULL CHECK (char_length(operation) BETWEEN 1 AND 100),
  key text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 255),
  request_hash text NOT NULL,
  response_status smallint,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id, operation, key),
  -- Only a member can own a key in an organization.
  FOREIGN KEY (tenant_id, user_id) REFERENCES continuityos.memberships (tenant_id, user_id)
);

-- Keys for requests made before there is an organization, such as creating one.
CREATE TABLE continuityos.user_idempotency_keys (
  user_id uuid NOT NULL REFERENCES continuityos.users (id),
  operation text NOT NULL CHECK (char_length(operation) BETWEEN 1 AND 100),
  key text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 255),
  request_hash text NOT NULL,
  response_status smallint,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, operation, key)
);

ALTER TABLE continuityos.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.idempotency_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.user_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.user_idempotency_keys FORCE ROW LEVEL SECURITY;

-- A member sees only their own keys, so one member cannot read another's stored responses.
CREATE POLICY own_keys ON continuityos.idempotency_keys
  USING (
    tenant_id = continuityos.current_tenant_id()
    AND user_id = continuityos.current_user_id()
  );
CREATE POLICY own_keys ON continuityos.user_idempotency_keys
  USING (user_id = continuityos.current_user_id());

-- An expired key is taken over by updating it, because the runtime role cannot delete.
GRANT SELECT, INSERT,
  UPDATE (request_hash, response_status, response_body, created_at, expires_at)
  ON continuityos.idempotency_keys, continuityos.user_idempotency_keys TO continuityos_app;

-- Down Migration

DROP TABLE continuityos.user_idempotency_keys, continuityos.idempotency_keys;
