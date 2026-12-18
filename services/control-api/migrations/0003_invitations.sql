-- Up Migration

-- Invitations by single-use link (ADR-0004, section 6). Only a hash of the link's token is stored.
CREATE TABLE continuityos.invitations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  -- Stored in lower case; compared with the invitee's verified email.
  email text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 320),
  role text NOT NULL CHECK (role IN ('admin', 'operator', 'engineer', 'viewer', 'auditor')),
  token_hash text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by uuid NOT NULL,
  accepted_by uuid REFERENCES continuityos.users (id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, invited_by) REFERENCES continuityos.memberships (tenant_id, user_id),
  CHECK ((status = 'accepted') = (accepted_by IS NOT NULL))
);
-- One pending invitation per email in an organization.
CREATE UNIQUE INDEX invitations_one_pending
  ON continuityos.invitations (tenant_id, email) WHERE status = 'pending';
CREATE INDEX invitations_invited_by
  ON continuityos.invitations (tenant_id, invited_by) WHERE status = 'pending';

ALTER TABLE continuityos.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.invitations FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON continuityos.invitations
  USING (tenant_id = continuityos.current_tenant_id());
-- Before the organization is known, the link's token reveals exactly one invitation.
CREATE POLICY by_token ON continuityos.invitations FOR SELECT
  USING (
    continuityos.current_tenant_id() IS NULL
    AND token_hash = nullif(current_setting('app.invitation_token_hash', true), '')
  );

GRANT SELECT, INSERT, UPDATE (status, accepted_by, updated_at)
  ON continuityos.invitations TO continuityos_app;

-- Down Migration

DROP TABLE continuityos.invitations;
