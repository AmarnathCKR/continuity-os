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

export interface Project {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly description: string | null;
  readonly status: RegistryStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const COLUMNS = [
  "id",
  "name",
  "slug",
  "description",
  "status",
  "created_at",
  "updated_at",
] as const;

interface ProjectRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  status: RegistryStatus;
  created_at: Date;
  updated_at: Date;
}

const toProject = (row: ProjectRow): Project => ({
  id: row.id,
  name: row.name,
  slug: row.slug,
  description: row.description,
  status: row.status,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

/** An empty description means none. */
const normalizeDescription = (description: string | null | undefined) =>
  description === undefined ? undefined : description || null;

export function createProject(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  organizationId: string,
  input: {
    name: string;
    slug: string;
    description?: string | null | undefined;
  },
  key: string,
): Promise<Result<Project>> {
  const values = {
    name: input.name,
    slug: input.slug,
    description: normalizeDescription(input.description) ?? null,
  };
  return authorizeWrite(
    database,
    { userId: actor.userId, organizationId, permission: "registry:write" },
    (tx) =>
      idempotency.run(
        tx,
        { tenantId: organizationId, userId: actor.userId },
        { key, operation: "createProject", input: values },
        async () => {
          let row: ProjectRow;
          try {
            row = await tx
              .insertInto("projects")
              .values({ tenant_id: organizationId, ...values })
              .returning(COLUMNS)
              .executeTakeFirstOrThrow();
          } catch (error) {
            if (violatesUnique(error, "projects_tenant_id_slug_key"))
              throw new AppError("SLUG_TAKEN", { cause: error });
            throw error;
          }
          await recordAudit(tx, actor, {
            tenantId: organizationId,
            action: "project.created",
            resourceType: "project",
            resourceId: row.id,
          });
          return { status: 201, body: toProject(row) };
        },
      ),
  );
}

export function getProject(
  database: TenantDatabase,
  userId: string,
  organizationId: string,
  projectId: string,
): Promise<Project> {
  return authorizeRead(
    database,
    { userId, organizationId, permission: "registry:read" },
    async (tx) => toProject(await findProject(tx, organizationId, projectId)),
  );
}

/** Newest first unless `order` is `asc`. */
export function listProjects(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: ListQuery & { status?: RegistryStatus | undefined },
): Promise<{ items: Project[]; nextCursor: string | null }> {
  return listPage(
    database,
    cursors,
    { userId, organizationId, operation: "listProjects", query },
    { status: query.status },
    async (tx, page) => {
      let rows = tx
        .selectFrom("projects")
        .select(COLUMNS)
        .where("tenant_id", "=", organizationId)
        .orderBy("id", page.order)
        .limit(page.limit + 1);
      if (query.status) rows = rows.where("status", "=", query.status);
      if (page.after !== undefined)
        rows = rows.where("id", page.order === "asc" ? ">" : "<", page.after);
      return (await rows.execute()).map(toProject);
    },
  );
}

/**
 * Renames, describes, archives or restores a project. Archiving locks the project, so it waits for
 * any system being added to it, and a system added later sees that it is archived.
 */
export function updateProject(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  projectId: string,
  change: {
    name?: string | undefined;
    description?: string | null | undefined;
    status?: RegistryStatus | undefined;
  },
): Promise<Project> {
  const wanted = {
    name: change.name,
    description: normalizeDescription(change.description),
    status: change.status,
  };
  return authorizeWrite(
    database,
    { userId: actor.userId, organizationId, permission: "registry:write" },
    async (tx) => {
      const current = await findProject(tx, organizationId, projectId, "lock");
      const fields = changedFields(current, wanted);
      if (fields.length === 0) return toProject(current);

      const row = await tx
        .updateTable("projects")
        .set({ ...wanted, updated_at: new Date() })
        .where("tenant_id", "=", organizationId)
        .where("id", "=", projectId)
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "project.updated",
        resourceType: "project",
        resourceId: projectId,
        changedFields: fields,
      });
      return toProject(row);
    },
  );
}

/**
 * Finds a project in this organization. A project in another organization is not found, like one that
 * does not exist. `share` is for adding to it; `lock` is for changing it (ADR-0004, section 3).
 */
export async function findProject(
  tx: Tx,
  organizationId: string,
  projectId: string,
  lock?: "share" | "lock",
): Promise<ProjectRow> {
  let query = tx
    .selectFrom("projects")
    .select(COLUMNS)
    .where("tenant_id", "=", organizationId)
    .where("id", "=", projectId);
  if (lock === "share") query = query.forShare();
  if (lock === "lock") query = query.forNoKeyUpdate();
  const row = await query.executeTakeFirst();
  if (!row) throw new AppError("NOT_FOUND");
  return row;
}
