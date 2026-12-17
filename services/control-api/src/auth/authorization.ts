import type { TenantDatabase, Tx } from "../database.ts";
import type { Role } from "../database-schema.ts";
import { AppError } from "../errors.ts";
import { hasPermission, type Permission } from "./permissions.ts";

export interface Membership {
  readonly id: string;
  readonly role: Role;
}

interface Access {
  readonly userId: string;
  /** From the URL: a requested scope, not proof of access. */
  readonly organizationId: string;
  readonly permission: Permission;
}

/** Runs a read for an active member who has the permission. */
export function authorizeRead<T>(
  database: TenantDatabase,
  access: Access,
  run: (tx: Tx, membership: Membership) => Promise<T>,
): Promise<T> {
  return database.withTenant(scopeOf(access), async (tx) => {
    const membership = await findMembership(tx, access);
    requirePermission(membership, access.permission);
    return run(tx, membership);
  });
}

/**
 * Runs a change for an active member who has the permission. The membership stays locked until the
 * change commits, so access cannot be revoked in between. Checking in the same transaction without
 * the lock is not enough.
 *
 * Locks must be taken in the order in ADR-0004: organization, caller's membership, then everything
 * else. Set `lockOrganization` when the change updates the organization or its members, or counts
 * something against a limit.
 */
export function authorizeWrite<T>(
  database: TenantDatabase,
  access: Access & { readonly lockOrganization?: boolean },
  run: (tx: Tx, membership: Membership) => Promise<T>,
): Promise<T> {
  return database.withTenant(scopeOf(access), async (tx) => {
    // First without a lock, so that people outside the organization cannot hold up its members.
    requirePermission(await findMembership(tx, access), access.permission);
    if (access.lockOrganization) {
      // Not FOR UPDATE, which would also block inserts that reference the organization.
      await tx
        .selectFrom("organizations")
        .select("id")
        .where("id", "=", access.organizationId)
        .forNoKeyUpdate()
        .executeTakeFirst();
    }
    // This is the check that counts: it waits for a revocation in progress and then sees it.
    const membership = await findMembership(tx, access, "locked");
    requirePermission(membership, access.permission);
    return run(tx, membership);
  });
}

async function findMembership(
  tx: Tx,
  access: Access,
  lock?: "locked",
): Promise<Membership> {
  let query = tx
    .selectFrom("memberships")
    .select(["id", "role"])
    .where("tenant_id", "=", access.organizationId)
    .where("user_id", "=", access.userId)
    .where("status", "=", "active");
  if (lock) query = query.forShare();
  const membership = await query.executeTakeFirst();
  // The same answer as for an organization that does not exist.
  if (!membership) throw new AppError("NOT_FOUND");
  return membership;
}

function requirePermission(
  membership: Membership,
  permission: Permission,
): void {
  if (!hasPermission(membership.role, permission))
    throw new AppError("FORBIDDEN");
}

function scopeOf(access: Access) {
  return { tenantId: access.organizationId, userId: access.userId };
}
