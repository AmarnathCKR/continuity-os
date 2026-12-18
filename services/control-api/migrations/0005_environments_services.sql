-- Up Migration

-- Environments and services of a system (REG-002, REG-003). Milestone 1 never changes them after
-- registration, so the runtime role may only read and insert.

-- Production is refused here as well as by the API (ADR-0004, section 11).
CREATE TABLE continuityos.environments (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  system_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(name) <= 63),
  kind text NOT NULL CHECK (kind IN ('sandbox', 'development', 'test', 'staging')),
  region_label text CHECK (char_length(region_label) BETWEEN 1 AND 63),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, system_id, name),
  UNIQUE (tenant_id, id),
  -- Target for links, which must stay within one system.
  UNIQUE (tenant_id, system_id, id),
  FOREIGN KEY (tenant_id, system_id) REFERENCES continuityos.systems (tenant_id, id)
);

CREATE TABLE continuityos.services (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  system_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(name) <= 63),
  -- A team or person, as free text. Not a reference to a member.
  owner text CHECK (char_length(owner) BETWEEN 1 AND 100),
  tags text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(tags) <= 20 AND array_position(tags, NULL) IS NULL),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, system_id, name),
  -- Also counts an organization's services for TENANT_MAX_REGISTERED_SERVICES.
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, system_id, id),
  FOREIGN KEY (tenant_id, system_id) REFERENCES continuityos.systems (tenant_id, id)
);

-- The environments a service runs in. Both keys include the system, so the database itself refuses a
-- link to another system's environment.
CREATE TABLE continuityos.service_environments (
  tenant_id uuid NOT NULL,
  system_id uuid NOT NULL,
  service_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, service_id, environment_id),
  FOREIGN KEY (tenant_id, system_id, service_id)
    REFERENCES continuityos.services (tenant_id, system_id, id),
  FOREIGN KEY (tenant_id, system_id, environment_id)
    REFERENCES continuityos.environments (tenant_id, system_id, id)
);
CREATE INDEX service_environments_environment
  ON continuityos.service_environments (tenant_id, environment_id);

ALTER TABLE continuityos.environments ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.environments FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.services ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.services FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.service_environments ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.service_environments FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON continuityos.environments
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.services
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.service_environments
  USING (tenant_id = continuityos.current_tenant_id());

GRANT SELECT, INSERT
  ON continuityos.environments, continuityos.services, continuityos.service_environments
  TO continuityos_app;

-- Down Migration

DROP TABLE continuityos.service_environments, continuityos.services, continuityos.environments;
