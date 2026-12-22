-- Up Migration

-- Agent credentials (ADR-0008, section 1). Only a hash of the token is stored, and the control API
-- cannot read even that: its SELECT grant leaves out token_hash.
CREATE TABLE continuityos.agent_credentials (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  environment_id uuid NOT NULL,
  service_id uuid,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  -- Lowercase hex SHA-256 of the whole token, prefix included.
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL DEFAULT '{events:write}' CHECK (scopes = '{events:write}'),
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Set once and never cleared.
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, id),
  -- Target for events, so that an event's credential belongs to its environment.
  UNIQUE (tenant_id, environment_id, id),
  FOREIGN KEY (tenant_id, environment_id) REFERENCES continuityos.environments (tenant_id, id),
  -- A service must be linked to the environment. Not checked when service_id is null.
  FOREIGN KEY (tenant_id, service_id, environment_id)
    REFERENCES continuityos.service_environments (tenant_id, service_id, environment_id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES continuityos.memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES continuityos.memberships (tenant_id, user_id),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CHECK (expires_at > created_at)
);
-- Counts an environment's unrevoked credentials for the limit of 20.
CREATE INDEX agent_credentials_unrevoked
  ON continuityos.agent_credentials (tenant_id, environment_id) WHERE revoked_at IS NULL;

ALTER TABLE continuityos.agent_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.agent_credentials FORCE ROW LEVEL SECURITY;

-- For the control API only (ADR-0008, section 5). A policy for every role would let the ingest role,
-- once its write transaction sets the tenant, list the organization's credentials.
CREATE POLICY tenant_isolation ON continuityos.agent_credentials TO continuityos_app
  USING (tenant_id = continuityos.current_tenant_id());

GRANT SELECT (id, tenant_id, environment_id, service_id, name, scopes, expires_at, created_by,
    created_at, revoked_at, revoked_by),
  INSERT (tenant_id, environment_id, service_id, name, token_hash, expires_at, created_by),
  UPDATE (revoked_at, revoked_by)
  ON continuityos.agent_credentials TO continuityos_app;

-- A revocation cannot be undone (ADR-0008, section 1), even by the runtime role, which may update
-- revoked_at.
CREATE FUNCTION continuityos.agent_credential_revocation_is_final() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'An agent credential revocation is final' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER revocation_is_final BEFORE UPDATE ON continuityos.agent_credentials
  FOR EACH ROW EXECUTE FUNCTION continuityos.agent_credential_revocation_is_final();

-- The key of a credential's advisory lock, (2, key), which ingestion takes shared and revocation
-- exclusive (ADR-0008, section 2). Both services call this, so they can never lock different keys.
-- The last 32 bits of a UUIDv7 are random; the first are a timestamp, so credentials created close
-- together would share a key.
CREATE FUNCTION continuityos.agent_credential_lock_key(credential_id uuid) RETURNS integer
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  RETURN ('x' || right(credential_id::text, 8))::bit(32)::integer;

-- Down Migration

DROP FUNCTION continuityos.agent_credential_lock_key(uuid);
DROP TABLE continuityos.agent_credentials;
DROP FUNCTION continuityos.agent_credential_revocation_is_final();
