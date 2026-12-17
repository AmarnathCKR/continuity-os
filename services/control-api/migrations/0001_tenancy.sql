-- Up Migration

-- Both return NULL when the context is missing. After a transaction that set one, PostgreSQL leaves
-- an empty string behind, which must also count as missing.
CREATE FUNCTION continuityos.current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE
  RETURN nullif(current_setting('app.tenant_id', true), '')::uuid;

CREATE FUNCTION continuityos.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  RETURN nullif(current_setting('app.user_id', true), '')::uuid;

CREATE TABLE continuityos.organizations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  -- Not unique: a conflict would reveal that another organization exists.
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 63),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE continuityos.users (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  oidc_issuer text NOT NULL,
  oidc_subject text NOT NULL,
  email text,
  display_name text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- A subject is unique only within its issuer.
  UNIQUE (oidc_issuer, oidc_subject)
);

CREATE TABLE continuityos.memberships (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  user_id uuid NOT NULL REFERENCES continuityos.users (id),
  role text NOT NULL
    CHECK (role IN ('owner', 'admin', 'operator', 'engineer', 'viewer', 'auditor')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id),
  -- Target for composite foreign keys.
  UNIQUE (tenant_id, id)
);
CREATE INDEX memberships_user_id ON continuityos.memberships (user_id);

CREATE TABLE continuityos.audit_events (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'system')),
  actor_id uuid,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id uuid,
  request_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (actor_type <> 'user' OR actor_id IS NOT NULL)
);
CREATE INDEX audit_events_tenant_created
  ON continuityos.audit_events (tenant_id, created_at DESC, id DESC);

-- FORCE also applies the policies to the table owner, which runs migrations.
ALTER TABLE continuityos.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.users FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.audit_events FORCE ROW LEVEL SECURITY;

-- Without WITH CHECK, the USING expression also applies to new and changed rows.
CREATE POLICY tenant_isolation ON continuityos.organizations
  USING (id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.memberships
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.audit_events
  USING (tenant_id = continuityos.current_tenant_id());

-- Before a tenant is chosen, users can list only their own memberships and those organizations.
CREATE POLICY own_memberships ON continuityos.memberships FOR SELECT
  USING (
    continuityos.current_tenant_id() IS NULL
    AND user_id = continuityos.current_user_id()
  );
CREATE POLICY own_organizations ON continuityos.organizations FOR SELECT
  USING (
    continuityos.current_tenant_id() IS NULL
    AND EXISTS (
      SELECT FROM continuityos.memberships AS m
      WHERE m.tenant_id = organizations.id
        AND m.user_id = continuityos.current_user_id()
        AND m.status = 'active'
    )
  );

-- At sign-in, the verified token identifies the user before their ID is known.
CREATE POLICY own_identity ON continuityos.users
  USING (
    oidc_issuer = nullif(current_setting('app.oidc_issuer', true), '')
    AND oidc_subject = nullif(current_setting('app.oidc_subject', true), '')
  );
CREATE POLICY fellow_members ON continuityos.users FOR SELECT
  USING (
    EXISTS (
      SELECT FROM continuityos.memberships AS m
      WHERE m.tenant_id = continuityos.current_tenant_id()
        AND m.user_id = users.id
    )
  );

-- Columns that identify a row or its tenant cannot be updated. Nothing can be deleted.
GRANT SELECT, INSERT, UPDATE (name, slug, status, updated_at)
  ON continuityos.organizations TO continuityos_app;
GRANT SELECT, INSERT, UPDATE (email, display_name, updated_at)
  ON continuityos.users TO continuityos_app;
GRANT SELECT, INSERT, UPDATE (role, status, updated_at)
  ON continuityos.memberships TO continuityos_app;
GRANT INSERT ON continuityos.audit_events TO continuityos_app;

-- Down Migration

DROP TABLE continuityos.audit_events, continuityos.memberships, continuityos.users,
  continuityos.organizations;
DROP FUNCTION continuityos.current_user_id(), continuityos.current_tenant_id();
