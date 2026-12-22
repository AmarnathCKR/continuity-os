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

/** Used only through raw SQL in idempotency.ts, so listed for completeness. */
interface IdempotencyColumns {
  operation: string;
  key: string;
  request_hash: string;
  response_status: number | null;
  response_body: unknown;
  created_at: Date;
  expires_at: Date;
}

interface IdempotencyKeysTable extends IdempotencyColumns {
  tenant_id: string;
  user_id: string;
}

interface UserIdempotencyKeysTable extends IdempotencyColumns {
  user_id: string;
}

interface InvitationsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  email: Immutable<string>;
  role: Immutable<Exclude<Role, "owner">>;
  token_hash: Immutable<string>;
  status: ColumnType<
    "pending" | "accepted" | "revoked" | "expired",
    undefined,
    "accepted" | "revoked" | "expired"
  >;
  invited_by: Immutable<string>;
  accepted_by: ColumnType<string | null, undefined, string>;
  expires_at: ColumnType<Date, unknown, never>;
  created_at: ImmutableDefault<Date>;
  updated_at: ColumnType<Date, Date | undefined, Date>;
}

export type RegistryStatus = "active" | "archived";

interface ProjectsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  name: string;
  slug: Immutable<string>;
  description: string | null;
  status: Generated<RegistryStatus>;
  created_at: ImmutableDefault<Date>;
  updated_at: Generated<Date>;
}

interface SystemsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  project_id: Immutable<string>;
  name: string;
  slug: Immutable<string>;
  owner: string | null;
  tags: Generated<string[]>;
  status: Generated<RegistryStatus>;
  created_at: ImmutableDefault<Date>;
  updated_at: Generated<Date>;
}

export type EnvironmentKind = "sandbox" | "development" | "test" | "staging";

/** Milestone 1 never changes environments, services or their links: no column can be updated. */
interface EnvironmentsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  system_id: Immutable<string>;
  name: Immutable<string>;
  kind: Immutable<EnvironmentKind>;
  region_label: Immutable<string | null>;
  status: ImmutableDefault<RegistryStatus>;
  created_at: ImmutableDefault<Date>;
  updated_at: ImmutableDefault<Date>;
}

interface ServicesTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  system_id: Immutable<string>;
  name: Immutable<string>;
  owner: Immutable<string | null>;
  tags: ImmutableDefault<string[]>;
  status: ImmutableDefault<RegistryStatus>;
  created_at: ImmutableDefault<Date>;
  updated_at: ImmutableDefault<Date>;
}

interface ServiceEnvironmentsTable {
  tenant_id: Immutable<string>;
  system_id: Immutable<string>;
  service_id: Immutable<string>;
  environment_id: Immutable<string>;
  created_at: ImmutableDefault<Date>;
}

/**
 * The runtime role can read neither the token hash nor any column it may not select, and can update
 * only the revocation (ADR-0008, section 5).
 */
interface AgentCredentialsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  environment_id: Immutable<string>;
  service_id: Immutable<string | null>;
  name: Immutable<string>;
  token_hash: ColumnType<never, string, never>;
  scopes: ColumnType<string[], never, never>;
  expires_at: ColumnType<Date, unknown, never>;
  created_by: Immutable<string>;
  created_at: ColumnType<Date, never, never>;
  revoked_at: ColumnType<Date | null, never, unknown>;
  revoked_by: ColumnType<string | null, never, string>;
}

export interface Database {
  organizations: OrganizationsTable;
  users: UsersTable;
  memberships: MembershipsTable;
  audit_events: AuditEventsTable;
  invitations: InvitationsTable;
  projects: ProjectsTable;
  systems: SystemsTable;
  environments: EnvironmentsTable;
  services: ServicesTable;
  service_environments: ServiceEnvironmentsTable;
  agent_credentials: AgentCredentialsTable;
  idempotency_keys: IdempotencyKeysTable;
  user_idempotency_keys: UserIdempotencyKeysTable;
}
