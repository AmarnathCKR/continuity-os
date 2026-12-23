import type { Member, Organization } from "@continuityos/api-client";

type Role = Organization["role"];

/**
 * What the console offers for members, from the permission matrix in ADR-0004, section 4. Only
 * decides what is shown; the API decides what is allowed and refuses the rest.
 */
export const canManageMembers = (role: Role): boolean =>
  role === "owner" || role === "admin";

/** `credentials:manage` in ADR-0008, section 4: seeing, creating and revoking agent credentials. */
export const canManageCredentials = (role: Role): boolean =>
  role === "owner" || role === "admin";

/** `events:read` in ADR-0008, section 4. Viewers and auditors do not have it. */
export const canReadEvents = (role: Role): boolean =>
  role !== "viewer" && role !== "auditor";

/** Roles that `actor` may give to someone. Only owners manage owners (ADR-0004, section 5). */
export function assignableRoles(actor: Role): readonly Member["role"][] {
  const roles: Member["role"][] = [
    "admin",
    "operator",
    "engineer",
    "viewer",
    "auditor",
  ];
  return actor === "owner" ? ["owner", ...roles] : roles;
}

/** Whether `actor` may change `target` at all: admins cannot change owners. */
export const canChangeMember = (actor: Role, target: Member): boolean =>
  canManageMembers(actor) && (actor === "owner" || target.role !== "owner");

/** Shown wherever a role is chosen, as ADR-0004 requires. */
export const IDENTICAL_ROLES_NOTICE =
  "Operator and engineer have the same permissions for now: they can see the organization, its members, its registry and its events. Viewers see the same except events. The names are reserved for experiments, contracts and recovery.";
