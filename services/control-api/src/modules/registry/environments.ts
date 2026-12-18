import { type Actor, recordAudit } from "../../audit.ts";
import { authorizeWrite } from "../../auth/authorization.ts";
import { type TenantDatabase, violatesUnique } from "../../database.ts";
import type { EnvironmentKind, RegistryStatus } from "../../database-schema.ts";
import { AppError } from "../../errors.ts";
import type { Idempotency, Result } from "../../idempotency.ts";
import type { CursorSigner } from "../../pagination.ts";
import { type ListQuery, listPage } from "./listing.ts";
import { findSystem } from "./systems.ts";

export interface Environment {
  readonly id: string;
  readonly systemId: string;
  readonly name: string;
  readonly kind: EnvironmentKind;
  readonly regionLabel: string | null;
  readonly status: RegistryStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const COLUMNS = [
  "environments.id",
  "environments.system_id",
  "environments.name",
  "environments.kind",
  "environments.region_label",
  "environments.status",
  "environments.created_at",
  "environments.updated_at",
] as const;

interface EnvironmentRow {
  id: string;
  system_id: string;
  name: string;
  kind: EnvironmentKind;
  region_label: string | null;
  status: RegistryStatus;
  created_at: Date;
  updated_at: Date;
}

const toEnvironment = (row: EnvironmentRow): Environment => ({
  id: row.id,
  systemId: row.system_id,
  name: row.name,
  kind: row.kind,
  regionLabel: row.region_label,
  status: row.status,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

/**
 * Registers an environment in an active system. The system stays locked with FOR SHARE until the
 * environment commits, so archiving it either waits or makes this request fail with 409.
 */
export function createEnvironment(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  organizationId: string,
  input: {
    systemId: string;
    name: string;
    kind: EnvironmentKind;
    regionLabel?: string | undefined;
  },
  key: string,
): Promise<Result<Environment>> {
  const values = {
    system_id: input.systemId,
    name: input.name,
    kind: input.kind,
    region_label: input.regionLabel ?? null,
  };
  return authorizeWrite(
    database,
    { userId: actor.userId, organizationId, permission: "registry:write" },
    (tx) =>
      idempotency.run(
        tx,
        { tenantId: organizationId, userId: actor.userId },
        { key, operation: "createEnvironment", input: values },
        async () => {
          const system = await findSystem(
            tx,
            organizationId,
            input.systemId,
            "share",
          );
          if (system.status === "archived")
            throw new AppError("SYSTEM_ARCHIVED");

          let row: EnvironmentRow;
          try {
            row = await tx
              .insertInto("environments")
              .values({ tenant_id: organizationId, ...values })
              .returning(COLUMNS)
              .executeTakeFirstOrThrow();
          } catch (error) {
            if (
              violatesUnique(error, "environments_tenant_id_system_id_name_key")
            )
              throw new AppError("NAME_TAKEN", { cause: error });
            throw error;
          }
          await recordAudit(tx, actor, {
            tenantId: organizationId,
            action: "environment.created",
            resourceType: "environment",
            resourceId: row.id,
          });
          return { status: 201, body: toEnvironment(row) };
        },
      ),
  );
}

/** Newest first unless `order` is `asc`. */
export function listEnvironments(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: ListQuery & {
    systemId?: string | undefined;
    projectId?: string | undefined;
  },
): Promise<{ items: Environment[]; nextCursor: string | null }> {
  return listPage(
    database,
    cursors,
    { userId, organizationId, operation: "listEnvironments", query },
    { systemId: query.systemId, projectId: query.projectId },
    async (tx, page) => {
      let rows = tx
        .selectFrom("environments")
        .select(COLUMNS)
        .where("environments.tenant_id", "=", organizationId)
        .orderBy("environments.id", page.order)
        .limit(page.limit + 1);
      if (query.systemId)
        rows = rows.where("environments.system_id", "=", query.systemId);
      if (query.projectId) {
        const projectId = query.projectId;
        rows = rows.where("environments.system_id", "in", (eb) =>
          eb
            .selectFrom("systems")
            .select("systems.id")
            .where("systems.tenant_id", "=", organizationId)
            .where("systems.project_id", "=", projectId),
        );
      }
      if (page.after !== undefined)
        rows = rows.where(
          "environments.id",
          page.order === "asc" ? ">" : "<",
          page.after,
        );
      return (await rows.execute()).map(toEnvironment);
    },
  );
}
