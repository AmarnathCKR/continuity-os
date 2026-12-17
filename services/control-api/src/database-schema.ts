import type { ColumnType, Generated } from "kysely";

// Mirrors services/control-api/migrations. Columns typed `never` for updates have no UPDATE grant.

type Immutable<T> = ColumnType<T, T, never>;
type ImmutableDefault<T> = ColumnType<T, T | undefined, never>;

export type Role =
  "owner" | "admin" | "operator" | "engineer" | "viewer" | "auditor";

interface OrganizationsTable {
  id: ImmutableDefault<string>;
  name: string;
  slug: string;
  status: Generated<"active" | "archived">;
  created_at: ImmutableDefault<Date>;
  updated_at: Generated<Date>;
}

interface UsersTable {
  id: ImmutableDefault<string>;
  oidc_issuer: Immutable<string>;
  oidc_subject: Immutable<string>;
  email: string | null;
  display_name: string | null;
  status: ImmutableDefault<"active" | "disabled">;
  created_at: ImmutableDefault<Date>;
  updated_at: Generated<Date>;
}

interface MembershipsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  user_id: Immutable<string>;
  role: Role;
  status: Generated<"active" | "disabled">;
  created_at: ImmutableDefault<Date>;
  updated_at: Generated<Date>;
}

/** Write-only for this service: the runtime role cannot read audit records. */
interface AuditEventsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  actor_type: Immutable<"user" | "system">;
  actor_id: Immutable<string | null>;
  action: Immutable<string>;
  resource_type: Immutable<string>;
  resource_id: Immutable<string | null>;
  request_id: Immutable<string | null>;
  metadata: ColumnType<never, string | undefined, never>;
  created_at: ImmutableDefault<Date>;
}

export interface Database {
  organizations: OrganizationsTable;
  users: UsersTable;
  memberships: MembershipsTable;
  audit_events: AuditEventsTable;
}
