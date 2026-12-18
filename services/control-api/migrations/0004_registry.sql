-- Up Migration

-- Projects group systems (REG-001, REG-002). Slugs are unique within an organization and never change.
CREATE TABLE continuityos.projects (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 63),
  description text CHECK (char_length(description) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug),
  -- Target for composite foreign keys, and the index for lists, which are ordered by ID.
  UNIQUE (tenant_id, id)
);

CREATE TABLE continuityos.systems (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 63),
  -- A team or person, as free text. Not a reference to a member.
  owner text CHECK (char_length(owner) BETWEEN 1 AND 100),
  tags text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(tags) <= 20 AND array_position(tags, NULL) IS NULL),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, slug),
  UNIQUE (tenant_id, id),
  -- The key alone does not stop a system being added to an archived project: creating one locks the
  -- project with FOR SHARE (ADR-0004, section 3).
  FOREIGN KEY (tenant_id, project_id) REFERENCES continuityos.projects (tenant_id, id)
);
CREATE INDEX systems_project ON continuityos.systems (tenant_id, project_id, id);

ALTER TABLE continuityos.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.projects FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.systems ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.systems FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON continuityos.projects
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.systems
  USING (tenant_id = continuityos.current_tenant_id());

-- Identity, tenant, parent and slug cannot be updated. Nothing can be deleted; archive instead.
GRANT SELECT, INSERT, UPDATE (name, description, status, updated_at)
  ON continuityos.projects TO continuityos_app;
GRANT SELECT, INSERT, UPDATE (name, owner, tags, status, updated_at)
  ON continuityos.systems TO continuityos_app;

-- Down Migration

DROP TABLE continuityos.systems, continuityos.projects;
