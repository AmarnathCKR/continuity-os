import { type Actor, recordAudit } from "../../audit.ts";
import { authorizeRead, authorizeWrite } from "../../auth/authorization.ts";
import {
  type TenantDatabase,
  type Tx,
  violatesUnique,
} from "../../database.ts";
import type { RegistryStatus } from "../../database-schema.ts";
import { AppError } from "../../errors.ts";
import type { Idempotency, Result } from "../../idempotency.ts";
import type { CursorSigner } from "../../pagination.ts";
import { changedFields, type ListQuery, listPage } from "./listing.ts";
import { findProject } from "./projects.ts";

export interface System {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly slug: string;
  readonly owner: string | null;
  readonly tags: string[];
  readonly status: RegistryStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const COLUMNS = [
  "id",
  "project_id",
  "name",
  "slug",
  "owner",
  "tags",
  "status",
  "created_at",
  "updated_at",
] as const;

interface SystemRow {
  id: string;
  project_id: string;
  name: string;
  slug: string;
  owner: string | null;
  tags: string[];
  status: RegistryStatus;
  created_at: Date;
  updated_at: Date;
}

const toSystem = (row: SystemRow): System => ({
  id: row.id,
  projectId: row.project_id,
  name: row.name,
  slug: row.slug,
  owner: row.owner,
  tags: row.tags,
  status: row.status,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

/** Repeated tags are kept once, in the order first given. */
export const uniqueTags = (tags: readonly string[] | undefined) =>
  tags === undefined ? undefined : [...new Set(tags)];

/**
 * Registers a system in an active project. The project stays locked with FOR SHARE until the system
 * commits, so archiving it either waits for this system or makes this request fail with 409. The
 * foreign key alone does not prevent that race (ADR-0004).
 */
export function createSystem(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  organizationId: string,
  input: {
    projectId: string;
    name: string;
    slug: string;
    owner?: string | null | undefined;
    tags?: string[] | undefined;
  },
  key: string,
): Promise<Result<System>> {
  const values = {
    project_id: input.projectId,
    name: input.name,
    slug: input.slug,
    owner: input.owner ?? null,
    tags: uniqueTags(input.tags) ?? [],
  };
  return authorizeWrite(
    database,
    { userId: actor.userId, organizationId, permission: "registry:write" },
    (tx) =>
      idempotency.run(
        tx,
        { tenantId: organizationId, userId: actor.userId },
        { key, operation: "createSystem", input: values },
        async () => {
          // After the idempotency key, as in the lock order of ADR-0004.
          const project = await findProject(
            tx,
            organizationId,
            input.projectId,
            "share",
          );
          if (project.status === "archived")
            throw new AppError("PROJECT_ARCHIVED");

          let row: SystemRow;
          try {
            row = await tx
              .insertInto("systems")
              .values({ tenant_id: organizationId, ...values })
              .returning(COLUMNS)
              .executeTakeFirstOrThrow();
          } catch (error) {
            if (violatesUnique(error, "systems_tenant_id_slug_key"))
              throw new AppError("SLUG_TAKEN", { cause: error });
            throw error;
          }
          await recordAudit(tx, actor, {
            tenantId: organizationId,
            action: "system.created",
            resourceType: "system",
            resourceId: row.id,
          });
          return { status: 201, body: toSystem(row) };
        },
      ),
  );
}

export function getSystem(
  database: TenantDatabase,
  userId: string,
  organizationId: string,
  systemId: string,
): Promise<System> {
  return authorizeRead(
    database,
    { userId, organizationId, permission: "registry:read" },
    async (tx) => toSystem(await findSystem(tx, organizationId, systemId)),
  );
}

/** Newest first unless `order` is `asc`. */
export function listSystems(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: ListQuery & {
    projectId?: string | undefined;
    status?: RegistryStatus | undefined;
  },
): Promise<{ items: System[]; nextCursor: string | null }> {
  return listPage(
    database,
    cursors,
    { userId, organizationId, operation: "listSystems", query },
    { projectId: query.projectId, status: query.status },
    async (tx, page) => {
      let rows = tx
        .selectFrom("systems")
        .select(COLUMNS)
        .where("tenant_id", "=", organizationId)
        .orderBy("id", page.order)
        .limit(page.limit + 1);
      if (query.projectId)
        rows = rows.where("project_id", "=", query.projectId);
      if (query.status) rows = rows.where("status", "=", query.status);
      if (page.after !== undefined)
        rows = rows.where("id", page.order === "asc" ? ">" : "<", page.after);
      return (await rows.execute()).map(toSystem);
    },
  );
}

/** Changes a system's name, owner, tags or status. Its project and slug never change. */
export function updateSystem(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  systemId: string,
  change: {
    name?: string | undefined;
    owner?: string | null | undefined;
    tags?: string[] | undefined;
    status?: RegistryStatus | undefined;
  },
): Promise<System> {
  const wanted = {
    name: change.name,
    owner: change.owner,
    tags: uniqueTags(change.tags),
    status: change.status,
  };
  return authorizeWrite(
    database,
    { userId: actor.userId, organizationId, permission: "registry:write" },
    async (tx) => {
      const current = await findSystem(tx, organizationId, systemId, "lock");
      const fields = changedFields(current, wanted);
      if (fields.length === 0) return toSystem(current);

      const row = await tx
        .updateTable("systems")
        .set({ ...wanted, updated_at: new Date() })
        .where("tenant_id", "=", organizationId)
        .where("id", "=", systemId)
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "system.updated",
        resourceType: "system",
        resourceId: systemId,
        changedFields: fields,
      });
      return toSystem(row);
    },
  );
}

/**
 * Finds a system in this organization. A system in another organization is not found, like one that
 * does not exist. `share` is for adding to it; `lock` is for changing it (ADR-0004, section 3).
 */
export async function findSystem(
  tx: Tx,
  organizationId: string,
  systemId: string,
  lock?: "share" | "lock",
): Promise<SystemRow> {
  let query = tx
    .selectFrom("systems")
    .select(COLUMNS)
    .where("tenant_id", "=", organizationId)
    .where("id", "=", systemId);
  if (lock === "share") query = query.forShare();
  if (lock === "lock") query = query.forNoKeyUpdate();
  const row = await query.executeTakeFirst();
  if (!row) throw new AppError("NOT_FOUND");
  return row;
}
