import { sql } from "kysely";
import { type Actor, recordAudit } from "../../audit.ts";
import { authorizeWrite } from "../../auth/authorization.ts";
import {
  type TenantDatabase,
  type Tx,
  violatesUnique,
} from "../../database.ts";
import type { RegistryStatus } from "../../database-schema.ts";
import { AppError } from "../../errors.ts";
import type { Idempotency, Result } from "../../idempotency.ts";
import type { CursorSigner } from "../../pagination.ts";
import { type ListQuery, listPage } from "./listing.ts";
import { findSystem, uniqueTags } from "./systems.ts";

export interface Service {
  readonly id: string;
  readonly systemId: string;
  readonly name: string;
  readonly owner: string | null;
  readonly tags: string[];
  /** In ID order, which is the order the environments were registered. */
  readonly environmentIds: string[];
  readonly status: RegistryStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const COLUMNS = [
  "services.id",
  "services.system_id",
  "services.name",
  "services.owner",
  "services.tags",
  "services.status",
  "services.created_at",
  "services.updated_at",
] as const;

interface ServiceRow {
  id: string;
  system_id: string;
  name: string;
  owner: string | null;
  tags: string[];
  status: RegistryStatus;
  created_at: Date;
  updated_at: Date;
  environment_ids: string[];
}

const toService = (row: ServiceRow): Service => ({
  id: row.id,
  systemId: row.system_id,
  name: row.name,
  owner: row.owner,
  tags: row.tags,
  environmentIds: row.environment_ids,
  status: row.status,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

/** The service's environments, as text so that the driver returns strings. */
const environmentIds = sql<string[]>`array(
  SELECT se.environment_id FROM service_environments AS se
  WHERE se.tenant_id = services.tenant_id AND se.service_id = services.id
  ORDER BY se.environment_id
)::text[]`.as("environment_ids");

/**
 * Registers a service in an active system, linked to environments of that system only. The
 * organization's services are counted while holding the organization lock, so parallel requests
 * cannot exceed `limit` (ADR-0004, section 11).
 */
export function createService(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  organizationId: string,
  input: {
    systemId: string;
    name: string;
    owner?: string | null | undefined;
    tags?: string[] | undefined;
    environmentIds?: string[] | undefined;
  },
  options: { key: string; limit: number },
): Promise<Result<Service>> {
  const values = {
    system_id: input.systemId,
    name: input.name,
    owner: input.owner ?? null,
    tags: uniqueTags(input.tags) ?? [],
  };
  // In lower case, as PostgreSQL returns them, repeats are found and the order matches the database's.
  const linked = [
    ...new Set((input.environmentIds ?? []).map((id) => id.toLowerCase())),
  ].sort();
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "registry:write",
      lockOrganization: true,
    },
    (tx) =>
      idempotency.run(
        tx,
        { tenantId: organizationId, userId: actor.userId },
        {
          key: options.key,
          operation: "createService",
          input: { ...values, environment_ids: linked },
        },
        async () => {
          const system = await findSystem(
            tx,
            organizationId,
            input.systemId,
            "share",
          );
          if (system.status === "archived")
            throw new AppError("SYSTEM_ARCHIVED");
          await requireEnvironments(tx, organizationId, input.systemId, linked);

          const { count } = await tx
            .selectFrom("services")
            .select((eb) => eb.fn.countAll<string>().as("count"))
            .where("tenant_id", "=", organizationId)
            .executeTakeFirstOrThrow();
          if (Number(count) >= options.limit)
            throw new AppError("SERVICE_LIMIT_REACHED");

          let row: Omit<ServiceRow, "environment_ids">;
          try {
            row = await tx
              .insertInto("services")
              .values({ tenant_id: organizationId, ...values })
              .returning(COLUMNS)
              .executeTakeFirstOrThrow();
          } catch (error) {
            if (violatesUnique(error, "services_tenant_id_system_id_name_key"))
              throw new AppError("NAME_TAKEN", { cause: error });
            throw error;
          }
          if (linked.length > 0)
            await tx
              .insertInto("service_environments")
              .values(
                linked.map((environmentId) => ({
                  tenant_id: organizationId,
                  system_id: input.systemId,
                  service_id: row.id,
                  environment_id: environmentId,
                })),
              )
              .execute();
          await recordAudit(tx, actor, {
            tenantId: organizationId,
            action: "service.created",
            resourceType: "service",
            resourceId: row.id,
          });
          return {
            status: 201,
            body: toService({ ...row, environment_ids: linked }),
          };
        },
      ),
  );
}

/**
 * Every environment must belong to the service's system. One in another system, or in another
 * organization, is not found, like one that does not exist. The links' foreign keys enforce the same.
 */
async function requireEnvironments(
  tx: Tx,
  organizationId: string,
  systemId: string,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const found = await tx
    .selectFrom("environments")
    .select("id")
    .where("tenant_id", "=", organizationId)
    .where("system_id", "=", systemId)
    .where("id", "in", ids)
    .execute();
  if (found.length !== ids.length) throw new AppError("NOT_FOUND");
}

/** Newest first unless `order` is `asc`. */
export function listServices(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: ListQuery & {
    systemId?: string | undefined;
    environmentId?: string | undefined;
  },
): Promise<{ items: Service[]; nextCursor: string | null }> {
  return listPage(
    database,
    cursors,
    { userId, organizationId, operation: "listServices", query },
    { systemId: query.systemId, environmentId: query.environmentId },
    async (tx, page) => {
      let rows = tx
        .selectFrom("services")
        .select([...COLUMNS, environmentIds])
        .where("services.tenant_id", "=", organizationId)
        .orderBy("services.id", page.order)
        .limit(page.limit + 1);
      if (query.systemId)
        rows = rows.where("services.system_id", "=", query.systemId);
      if (query.environmentId) {
        const environmentId = query.environmentId;
        rows = rows.where(({ exists, selectFrom }) =>
          exists(
            selectFrom("service_environments as se")
              .select("se.service_id")
              .where("se.tenant_id", "=", organizationId)
              .where("se.environment_id", "=", environmentId)
              .whereRef("se.service_id", "=", "services.id"),
          ),
        );
      }
      if (page.after !== undefined)
        rows = rows.where(
          "services.id",
          page.order === "asc" ? ">" : "<",
          page.after,
        );
      return (await rows.execute()).map(toService);
    },
  );
}
