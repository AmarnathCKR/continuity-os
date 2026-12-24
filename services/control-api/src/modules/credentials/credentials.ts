import { createHash, randomBytes } from "node:crypto";
import { sql } from "kysely";
import { type Actor, recordAudit } from "../../audit.ts";
import { authorizeRead, authorizeWrite } from "../../auth/authorization.ts";
import type { TenantDatabase, Tx } from "../../database.ts";
import { AppError } from "../../errors.ts";
import type { Idempotency } from "../../idempotency.ts";
import { type CursorSigner, toPage } from "../../pagination.ts";
import { findProject } from "../registry/projects.ts";
import { findSystem } from "../registry/systems.ts";

/** Lets secret scanners find leaked tokens (ADR-0008, section 1). */
const TOKEN_PREFIX = "cos_agent_";
/** Unrevoked and unexpired credentials per environment, counted under the organization lock. */
export const MAX_ACTIVE_PER_ENVIRONMENT = 20;
/** Advisory lock class for credentials. Class 1 is the relay's leadership (ADR-0007, section 5). */
const LOCK_CLASS = 2;

export interface AgentCredential {
  readonly id: string;
  readonly name: string;
  readonly environmentId: string;
  readonly serviceId: string | null;
  readonly scopes: "events:write"[];
  /** `expired` is shown as soon as the time passes; a revoked credential stays `revoked`. */
  readonly status: "active" | "expired" | "revoked";
  readonly expiresAt: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
  readonly revokedBy: string | null;
}

/** Listed explicitly: token_hash is never selected, and the runtime role cannot select it anyway. */
const COLUMNS = [
  "id",
  "name",
  "environment_id",
  "service_id",
  "scopes",
  "expires_at",
  "created_by",
  "created_at",
  "revoked_at",
  "revoked_by",
  // Decided by PostgreSQL, whose clock set the time and which decides for the gateway too.
  sql<boolean>`expires_at <= now()`.as("expired"),
] as const;

interface CredentialRow {
  id: string;
  name: string;
  environment_id: string;
  service_id: string | null;
  scopes: string[];
  expires_at: Date;
  created_by: string;
  created_at: Date;
  revoked_at: Date | null;
  revoked_by: string | null;
  expired: boolean;
}

const toCredential = (row: CredentialRow): AgentCredential => ({
  id: row.id,
  name: row.name,
  environmentId: row.environment_id,
  serviceId: row.service_id,
  // The only value the table's check allows.
  scopes: row.scopes as "events:write"[],
  status:
    row.revoked_at !== null ? "revoked" : row.expired ? "expired" : "active",
  expiresAt: row.expires_at.toISOString(),
  createdBy: row.created_by,
  createdAt: row.created_at.toISOString(),
  revokedAt: row.revoked_at?.toISOString() ?? null,
  revokedBy: row.revoked_by,
});

/** The stored form of a token. The gateway hashes the bearer value the same way. */
const hashToken = (token: string) =>
  createHash("sha256").update(token, "utf8").digest("hex");

/** 32 random bytes as 43 base64url characters, after the prefix. */
const newToken = () =>
  `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;

/**
 * Creates a credential for one environment, and optionally one service linked to it. Returns the
 * token, which exists nowhere else; a replay of the request returns the credential without it. The
 * token is never logged, audited or stored for replays.
 *
 * Lock order (ADR-0004, section 3): organization, caller's membership, idempotency key, then the
 * project and system `FOR SHARE`, so that an archive waits for the creation or the creation sees it.
 */
export function createAgentCredential(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  organizationId: string,
  input: {
    name: string;
    environmentId: string;
    serviceId?: string | undefined;
  },
  options: { key: string; ttlDays: number },
): Promise<{ credential: AgentCredential; token?: string; status: number }> {
  // In lower case, as PostgreSQL returns them, so the same request always has the same fingerprint.
  const values = {
    name: input.name,
    environment_id: input.environmentId.toLowerCase(),
    service_id: input.serviceId?.toLowerCase() ?? null,
  };
  let token: string | undefined;
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "credentials:manage",
      lockOrganization: true,
    },
    async (tx) => {
      const result = await idempotency.run(
        tx,
        { tenantId: organizationId, userId: actor.userId },
        { key: options.key, operation: "createAgentCredential", input: values },
        async () => {
          await requireActiveScope(tx, organizationId, values);

          const { count } = await tx
            .selectFrom("agent_credentials")
            .select((eb) => eb.fn.countAll<string>().as("count"))
            .where("tenant_id", "=", organizationId)
            .where("environment_id", "=", values.environment_id)
            .where("revoked_at", "is", null)
            .where("expires_at", ">", sql<Date>`now()`)
            .executeTakeFirstOrThrow();
          if (Number(count) >= MAX_ACTIVE_PER_ENVIRONMENT)
            throw new AppError("CREDENTIAL_LIMIT_REACHED");

          token = newToken();
          const row = await tx
            .insertInto("agent_credentials")
            .values({
              tenant_id: organizationId,
              ...values,
              token_hash: hashToken(token),
              created_by: actor.userId,
              expires_at: sql<Date>`now() + make_interval(hours => ${options.ttlDays * 24})`,
            })
            .returning(COLUMNS)
            .executeTakeFirstOrThrow();
          await recordAudit(tx, actor, {
            tenantId: organizationId,
            action: "agent_credential.created",
            resourceType: "agent_credential",
            resourceId: row.id,
            references: {
              environmentId: row.environment_id,
              serviceId: row.service_id,
            },
          });
          return { status: 201, body: toCredential(row) };
        },
      );
      return {
        credential: result.body,
        status: result.status,
        ...(!result.replayed && token !== undefined && { token }),
      };
    },
  );
}

/**
 * The environment must exist in the organization, with its project and system active, and the
 * service, if any, must be linked to it. Anything in another organization is not found, like
 * something that does not exist. The foreign keys enforce the same.
 */
async function requireActiveScope(
  tx: Tx,
  organizationId: string,
  scope: { environment_id: string; service_id: string | null },
): Promise<void> {
  const environment = await tx
    .selectFrom("environments")
    .innerJoin("systems", (join) =>
      join
        .onRef("systems.tenant_id", "=", "environments.tenant_id")
        .onRef("systems.id", "=", "environments.system_id"),
    )
    .select(["environments.system_id", "systems.project_id"])
    .where("environments.tenant_id", "=", organizationId)
    .where("environments.id", "=", scope.environment_id)
    .executeTakeFirst();
  if (!environment) throw new AppError("NOT_FOUND");

  const project = await findProject(
    tx,
    organizationId,
    environment.project_id,
    "share",
  );
  const system = await findSystem(
    tx,
    organizationId,
    environment.system_id,
    "share",
  );
  if (project.status === "archived") throw new AppError("PROJECT_ARCHIVED");
  if (system.status === "archived") throw new AppError("SYSTEM_ARCHIVED");

  if (scope.service_id !== null) {
    const link = await tx
      .selectFrom("service_environments")
      .select("service_id")
      .where("tenant_id", "=", organizationId)
      .where("service_id", "=", scope.service_id)
      .where("environment_id", "=", scope.environment_id)
      .executeTakeFirst();
    if (!link) throw new AppError("NOT_FOUND");
  }
}

/** Newest first. Never includes tokens or their hashes. */
export function listAgentCredentials(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  query: {
    limit: number;
    cursor?: string | undefined;
    environmentId?: string | undefined;
  },
): Promise<{ items: AgentCredential[]; nextCursor: string | null }> {
  const environmentId = query.environmentId?.toLowerCase();
  const scope = {
    operation: "listAgentCredentials",
    owner: organizationId,
    sort: "-id",
    filters: { environmentId },
  };
  const before =
    query.cursor === undefined
      ? undefined
      : cursors.decode(scope, query.cursor);
  return authorizeRead(
    database,
    { userId, organizationId, permission: "credentials:manage" },
    async (tx) => {
      let rows = tx
        .selectFrom("agent_credentials")
        .select(COLUMNS)
        .where("tenant_id", "=", organizationId)
        .orderBy("id", "desc")
        .limit(query.limit + 1);
      if (environmentId !== undefined)
        rows = rows.where("environment_id", "=", environmentId);
      if (before !== undefined) rows = rows.where("id", "<", before);
      return toPage(
        (await rows.execute()).map(toCredential),
        query.limit,
        (id) => cursors.encode(scope, id),
      );
    },
  );
}

/**
 * Revokes a credential immediately and for good. Expired credentials can be revoked; revoking one
 * that is already revoked changes nothing and returns it.
 *
 * Ingestion holds the credential's advisory lock shared while it writes a batch (ADR-0008, section 2).
 * Taking it exclusively here waits for those batches, and later batches wait for this one, so once the
 * revocation commits no event is accepted with the credential. If the wait times out, the
 * transaction rolls back and the request fails with 503: it never reports a revocation that did not
 * happen. The request timer runs separately from the database's, so a 503 can rarely arrive while the
 * revocation still commits. Revoking again is always safe.
 */
export function revokeAgentCredential(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  credentialId: string,
): Promise<AgentCredential> {
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "credentials:manage",
    },
    async (tx) => {
      const found = await tx
        .selectFrom("agent_credentials")
        .select(COLUMNS)
        .where("tenant_id", "=", organizationId)
        .where("id", "=", credentialId)
        .executeTakeFirst();
      if (!found) throw new AppError("NOT_FOUND");
      // Final once set (a trigger enforces it), so there is nothing to wait for.
      if (found.revoked_at !== null) return toCredential(found);

      // Item 3a of the lock order: after the caller's membership.
      await sql`SELECT pg_advisory_xact_lock(${LOCK_CLASS}, continuityos.agent_credential_lock_key(${found.id}::uuid))`.execute(
        tx,
      );
      const revoked = await tx
        .updateTable("agent_credentials")
        .set({ revoked_at: sql`now()`, revoked_by: actor.userId })
        .where("tenant_id", "=", organizationId)
        .where("id", "=", found.id)
        .where("revoked_at", "is", null)
        .returning(COLUMNS)
        .executeTakeFirst();
      if (!revoked) {
        const current = await tx
          .selectFrom("agent_credentials")
          .select(COLUMNS)
          .where("tenant_id", "=", organizationId)
          .where("id", "=", found.id)
          .executeTakeFirstOrThrow();
        return toCredential(current);
      }
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "agent_credential.revoked",
        resourceType: "agent_credential",
        resourceId: revoked.id,
        changedFields: ["revokedAt", "revokedBy"],
        references: {
          environmentId: revoked.environment_id,
          serviceId: revoked.service_id,
        },
      });
      return toCredential(revoked);
    },
  );
}
