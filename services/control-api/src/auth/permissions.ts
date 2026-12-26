import type { Role } from "../database-schema.ts";

export type Permission =
  | "organization:read"
  | "organization:update"
  | "members:read"
  | "members:manage"
  | "owners:manage"
  | "registry:read"
  | "registry:write"
  | "credentials:manage"
  | "events:read"
  | "contracts:read"
  | "contracts:write"
  | "contracts:publish";

const READ_ALL = [
  "organization:read",
  "members:read",
  "registry:read",
] as const satisfies Permission[];

/** Event data is application data, which viewers do not see (ADR-0008, section 4). */
const READ_EVENTS = [
  ...READ_ALL,
  "events:read",
] as const satisfies Permission[];

/** Contracts and their results are readable by every role but the auditor (ADR-0015). */
const READ_CONTRACTS = "contracts:read" satisfies Permission;
/** Engineers write and validate drafts; only owners and admins publish (ADR-0015). */
const WRITE_CONTRACTS = "contracts:write" satisfies Permission;

const MANAGE = [
  ...READ_EVENTS,
  READ_CONTRACTS,
  WRITE_CONTRACTS,
  "contracts:publish",
  "organization:update",
  "members:manage",
  "registry:write",
  "credentials:manage",
] as const satisfies Permission[];

/** The matrix in ADR-0004, extended by ADR-0008 and ADR-0015. Anything not listed is denied. */
const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  owner: new Set([...MANAGE, "owners:manage"]),
  admin: new Set(MANAGE),
  // Operators run the platform and read; engineers also prepare contracts.
  operator: new Set([...READ_EVENTS, READ_CONTRACTS]),
  engineer: new Set([...READ_EVENTS, READ_CONTRACTS, WRITE_CONTRACTS]),
  viewer: new Set([...READ_ALL, READ_CONTRACTS]),
  auditor: new Set(["organization:read"]),
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}
