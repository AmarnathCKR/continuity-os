import type { Actor } from "../../audit.ts";
import { recordAudit } from "../../audit.ts";
import { authorizeRead, authorizeWrite } from "../../auth/authorization.ts";
import type { TenantDatabase, Tx } from "../../database.ts";
import type { Role } from "../../database-schema.ts";
import type { Idempotency, Result } from "../../idempotency.ts";
import { type CursorSigner, toPage } from "../../pagination.ts";

export interface Organization {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: "active" | "archived";
  /** The caller's role. */
  readonly role: Role;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const COLUMNS = [
  "organizations.id",
  "organizations.name",
  "organizations.slug",
  "organizations.status",
  "organizations.created_at",
  "organizations.updated_at",
] as const;

interface Row {
  id: string;
  name: string;
  slug: string;
  status: "active" | "archived";
  created_at: Date;
  updated_at: Date;
}

export const toOrganization = (row: Row, role: Role): Organization => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  status: row.status,
  role,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

/** Creates the organization with the caller as its first owner. A retry returns the first result. */
export function createOrganization(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  input: { name: string; slug: string },
  key: string,
): Promise<Result<Organization>> {
  return database.withNewTenant(actor, (tx, tenantId) =>
    idempotency.run(
      tx,
      { userId: actor.userId },
      { key, operation: "createOrganization", input },
      async () => ({
        status: 201,
        body: await insertOrganization(tx, actor, input, tenantId),
      }),
    ),
  );
}

async function insertOrganization(
  tx: Tx,
  actor: Actor,
  input: { name: string; slug: string },
  tenantId: string,
): Promise<Organization> {
  const row = await tx
    .insertInto("organizations")
    .values({ id: tenantId, name: input.name, slug: input.slug })
    .returning(COLUMNS)
    .executeTakeFirstOrThrow();
  await tx
    .insertInto("memberships")
    .values({ tenant_id: tenantId, user_id: actor.userId, role: "owner" })
    .execute();
  await recordAudit(tx, actor, {
    tenantId,
    action: "organization.created",
    resourceType: "organization",
    resourceId: tenantId,
  });
  return toOrganization(row, "owner");
}

export function getOrganization(
  database: TenantDatabase,
  userId: string,
  organizationId: string,
): Promise<Organization> {
  return authorizeRead(
    database,
    { userId, organizationId, permission: "organization:read" },
    async (tx, { role }) => {
      const row = await tx
        .selectFrom("organizations")
        .select(COLUMNS)
        .where("id", "=", organizationId)
        .executeTakeFirstOrThrow();
      return toOrganization(row, role);
    },
  );
}

export function renameOrganization(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  name: string,
): Promise<Organization> {
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "organization:update",
      lockOrganization: true,
    },
    async (tx, { role }) => {
      const current = await tx
        .selectFrom("organizations")
        .select(COLUMNS)
        .where("id", "=", organizationId)
        .executeTakeFirstOrThrow();
      if (current.name === name) return toOrganization(current, role);

      const row = await tx
        .updateTable("organizations")
        .set({ name, updated_at: new Date() })
        .where("id", "=", organizationId)
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "organization.updated",
        resourceType: "organization",
        resourceId: organizationId,
        changedFields: ["name"],
      });
      return toOrganization(row, role);
    },
  );
}

/** Lists the organizations in which the user is an active member, newest first. */
export async function listOrganizations(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  page: { limit: number; cursor?: string | undefined },
): Promise<{ items: Organization[]; nextCursor: string | null }> {
  const scope = {
    operation: "listMyOrganizations",
    owner: userId,
    sort: "-id",
  };
  const before =
    page.cursor === undefined ? undefined : cursors.decode(scope, page.cursor);

  const rows = await database.withUser({ userId }, (tx) => {
    // IDs are UUIDv7, so their order is the order of creation.
    let query = tx
      .selectFrom("memberships")
      .innerJoin("organizations", "organizations.id", "memberships.tenant_id")
      .select([...COLUMNS, "memberships.role"])
      .where("memberships.user_id", "=", userId)
      .where("memberships.status", "=", "active")
      .orderBy("organizations.id", "desc")
      .limit(page.limit + 1);
    if (before !== undefined)
      query = query.where("organizations.id", "<", before);
    return query.execute();
  });
  return toPage(
    rows.map((row) => toOrganization(row, row.role)),
    page.limit,
    (position) => cursors.encode(scope, position),
  );
}
