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

/**
 * The control API only reads events and their summaries (ADR-0008, section 5). `data` is left out on
 * purpose: node-postgres would round its large numbers, so it is read as text (see events.ts).
 */
interface EventInboxTable {
  id: ColumnType<string, never, never>;
  tenant_id: ColumnType<string, never, never>;
  system_id: ColumnType<string, never, never>;
  environment_id: ColumnType<string, never, never>;
  service_id: ColumnType<string | null, never, never>;
  credential_id: ColumnType<string, never, never>;
  type: ColumnType<string, never, never>;
  event_time: ColumnType<Date, never, never>;
  received_at: ColumnType<Date, never, never>;
  clock_skew: ColumnType<boolean, never, never>;
  correlation_id: ColumnType<string, never, never>;
  /** The normalized attributes, without `data`. */
  envelope: ColumnType<Record<string, unknown>, never, never>;
}

interface CorrelationSummariesTable {
  tenant_id: ColumnType<string, never, never>;
  environment_id: ColumnType<string, never, never>;
  correlation_id: ColumnType<string, never, never>;
  first_event_time: ColumnType<Date, never, never>;
  last_event_time: ColumnType<Date, never, never>;
  /** A bigint, which node-postgres returns as text. */
  event_count: ColumnType<string, never, never>;
  latest_record_id: ColumnType<string, never, never>;
  latest_type: ColumnType<string, never, never>;
}

/** A contract's identity and target, fixed when it is created (ADR-0013, section 5). */
interface ContractsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  project_id: Immutable<string>;
  system_id: Immutable<string>;
  environment_id: Immutable<string>;
  name: Immutable<string>;
  process: Immutable<string>;
  created_by: Immutable<string>;
  created_at: ColumnType<Date, never, never>;
}

/**
 * A version. Publishing sets state and reviewer_note and changes nothing else; the database sets the
 * publisher from the session's user, published_at and effective_at, and refuses any later change
 * (ADR-0013, section 5).
 */
interface ContractVersionsTable {
  id: ImmutableDefault<string>;
  tenant_id: Immutable<string>;
  contract_id: Immutable<string>;
  version: Immutable<number>;
  state: ColumnType<"draft" | "published", never, "published">;
  revision: ColumnType<number, never, number>;
  source: string;
  /** The normalized form, or null for a draft that does not validate. */
  document: ColumnType<
    Record<string, unknown> | null,
    string | null,
    string | null
  >;
  checksum: string | null;
  schema_version: ColumnType<string, never, never>;
  change_summary: string | null;
  created_by: Immutable<string>;
  created_at: ColumnType<Date, never, never>;
  updated_by: string;
  updated_at: ColumnType<Date, never, Date>;
  published_by: ColumnType<string | null, never, never>;
  published_at: ColumnType<Date | null, never, never>;
  effective_at: ColumnType<Date | null, never, never>;
  reviewer_note: ColumnType<string | null, never, string | null>;
}

/** Results, which the control API only reads (ADR-0014, section 9). */
interface InvariantEvaluationsTable {
  id: ColumnType<string, never, never>;
  tenant_id: ColumnType<string, never, never>;
  contract_version_id: ColumnType<string, never, never>;
  invariant_id: ColumnType<string, never, never>;
  instance_id: ColumnType<string, never, never>;
  sequence: ColumnType<number, never, never>;
  result: ColumnType<
    "pass" | "fail" | "indeterminate" | "not_applicable",
    never,
    never
  >;
  reason: ColumnType<string | null, never, never>;
  correlation_id: ColumnType<string | null, never, never>;
  evidence_refs: ColumnType<string[], never, never>;
  evidence_count: ColumnType<number, never, never>;
  supersedes: ColumnType<string | null, never, never>;
  evaluated_at: ColumnType<Date, never, never>;
}

/** What a version tracks, and what it no longer tracks because of its limit (ADR-0014, section 11). */
interface ContractVersionTrackingTable {
  tenant_id: ColumnType<string, never, never>;
  contract_version_id: ColumnType<string, never, never>;
  /** Bigints, which node-postgres returns as text. */
  tracked: ColumnType<string, never, never>;
  untracked: ColumnType<string, never, never>;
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
  event_inbox: EventInboxTable;
  correlation_summaries: CorrelationSummariesTable;
  contracts: ContractsTable;
  contract_versions: ContractVersionsTable;
  invariant_evaluations: InvariantEvaluationsTable;
  contract_version_tracking: ContractVersionTrackingTable;
  idempotency_keys: IdempotencyKeysTable;
  user_idempotency_keys: UserIdempotencyKeysTable;
}
