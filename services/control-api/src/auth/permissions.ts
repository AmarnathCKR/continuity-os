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
  | "events:read";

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

const MANAGE = [
  ...READ_EVENTS,
  "organization:update",
  "members:manage",
  "registry:write",
  "credentials:manage",
] as const satisfies Permission[];

/** The matrix in ADR-0004, extended by ADR-0008. Anything not listed is denied. */
const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  owner: new Set([...MANAGE, "owners:manage"]),
  admin: new Set(MANAGE),
  // Identical for now. The names are reserved for experiments, contracts and recovery.
  operator: new Set(READ_EVENTS),
  engineer: new Set(READ_EVENTS),
  viewer: new Set(READ_ALL),
  auditor: new Set(["organization:read"]),
};

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}
