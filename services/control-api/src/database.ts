import type { Meter } from "@opentelemetry/api";
import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import pg from "pg";
import type { Config } from "./config.ts";
import type { Database } from "./database-schema.ts";
import { AppError } from "./errors.ts";

export type Tx = Transaction<Database>;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A reason not to start that is safe to show: it contains no connection details. */
export class DatabaseStartupError extends Error {
  override name = "DatabaseStartupError";
}

/**
 * The only way to reach tenant data. Queries run inside withTenant, withUser or withIdentity, which
 * set the context that row-level security requires. Without it, every query returns nothing (ADR-0004).
 */
export class TenantDatabase {
  readonly #pool: pg.Pool;
  readonly #db: Kysely<Database>;

  constructor(
    config: Config,
    options: { meter: Meter; onIdleError: (error: Error) => void },
  ) {
    const timeout = config.DB_STATEMENT_TIMEOUT_MS;
    this.#pool = new pg.Pool({
      connectionString: config.DATABASE_URL,
      application_name: "control-api",
      options: "-c search_path=continuityos",
      min: config.DB_POOL_MIN,
      max: config.DB_POOL_MAX,
      connectionTimeoutMillis: timeout,
      statement_timeout: timeout,
      lock_timeout: timeout,
      idle_in_transaction_session_timeout: timeout,
    });
    // Without a listener, losing an idle connection would stop the process.
    this.#pool.on("error", options.onIdleError);
    this.#db = new Kysely({
      dialect: new PostgresDialect({ pool: this.#pool }),
    });
    observePool(this.#pool, options.meter);
  }

  /**
   * Runs one transaction for one organization. The tenant ID is only a requested scope: the caller
   * must still check the user's membership inside the transaction.
   */
  withTenant<T>(
    scope: { tenantId: string; userId: string },
    run: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.#transaction(
      { tenant: scope.tenantId, user: scope.userId },
      run,
    );
  }

  /** Runs one transaction in the scope of an organization that the caller is about to create. */
  withNewTenant<T>(
    scope: { userId: string },
    run: (tx: Tx, tenantId: string) => Promise<T>,
  ): Promise<T> {
    return this.#transaction({ user: scope.userId }, async (tx) => {
      const { rows } = await sql<{ id: string }>`SELECT uuidv7() AS id`.execute(
        tx,
      );
      const tenantId = rows[0]?.id ?? "";
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(
        tx,
      );
      return run(tx, tenantId);
    });
  }

  /** Runs one transaction in which only the user's own memberships are visible. */
  withUser<T>(
    scope: { userId: string },
    run: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.#transaction({ user: scope.userId }, run);
  }

  /** Runs one transaction in which only the user row of a verified identity is visible. */
  async withIdentity<T>(
    identity: { issuer: string; subject: string },
    run: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    if (!identity.issuer || !identity.subject)
      throw new TypeError("Database context needs an issuer and a subject");
    return this.#transaction(
      { issuer: identity.issuer, subject: identity.subject },
      run,
    );
  }

  /**
   * Runs one transaction in which only the invitation with this token hash is visible. Once its
   * organization is known, `enterOrganization` switches the transaction to that organization.
   */
  withInvitation<T>(
    scope: { userId: string; tokenHash: string },
    run: (
      tx: Tx,
      enterOrganization: (id: string) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    return this.#transaction(
      { user: scope.userId, invitationHash: scope.tokenHash },
      (tx) =>
        run(tx, async (id) => {
          if (!UUID.test(id))
            throw new TypeError("Database context needs a UUID");
          await sql`SELECT set_config('app.tenant_id', ${id}, true)`.execute(
            tx,
          );
        }),
    );
  }

  async #transaction<T>(
    context: {
      tenant?: string;
      user?: string;
      issuer?: string;
      subject?: string;
      invitationHash?: string;
    },
    run: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    // An empty tenant ID would otherwise mean "no tenant", which permits different reads.
    for (const id of [context.tenant, context.user]) {
      if (id !== undefined && !UUID.test(id))
        throw new TypeError("Database context needs a UUID");
    }
    try {
      return await this.#db.transaction().execute(async (tx) => {
        // `true` limits the setting to this transaction, so a pooled connection cannot keep it.
        await sql`SELECT
          set_config('app.tenant_id', ${context.tenant ?? ""}, true),
          set_config('app.user_id', ${context.user ?? ""}, true),
          set_config('app.oidc_issuer', ${context.issuer ?? ""}, true),
          set_config('app.oidc_subject', ${context.subject ?? ""}, true),
          set_config('app.invitation_token_hash', ${context.invitationHash ?? ""}, true)`.execute(
          tx,
        );
        return run(tx);
      });
    } catch (error) {
      throw translateError(error);
    }
  }

  async ping(): Promise<void> {
    try {
      await this.#pool.query("SELECT 1");
    } catch (error) {
      throw translateError(error);
    }
  }

  /**
   * Refuses any role that could bypass or switch off row-level security, directly or by SET ROLE, and
   * any login that switched to the runtime role from another. These are the rules of
   * `continuityos.role_problems()`, which the ingestion services use; a test keeps the two in step.
   */
  async assertRestrictedRole(): Promise<void> {
    let restricted: boolean | undefined;
    try {
      const { rows } = await this.#pool.query<{ restricted: boolean }>(
        RESTRICTED_ROLE_QUERY,
      );
      restricted = rows[0]?.restricted;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : "";
      throw new DatabaseStartupError(
        `Cannot check the database role (${code || "no connection"}). Is PostgreSQL running? See \`make db-bootstrap\`.`,
        { cause: error },
      );
    }
    if (restricted !== true) {
      throw new DatabaseStartupError(
        "DATABASE_URL uses a role that can bypass tenant isolation. Use continuityos_app.",
      );
    }
  }

  async close(): Promise<void> {
    // Not #db.destroy(): it leaves the pool open if Kysely has not run a query yet.
    await this.#pool.end();
  }
}

/**
 * True when neither the session's login role nor its current role, nor any role either can become, could
 * bypass tenant isolation. Written out rather than calling `continuityos.role_problems()`, so the API
 * also refuses a role before migrations have run; an integration test keeps the two in step.
 */
export const RESTRICTED_ROLE_QUERY = `
  SELECT NOT EXISTS (
    SELECT FROM pg_roles AS r
    WHERE (pg_has_role(current_user, r.oid, 'MEMBER') OR pg_has_role(session_user, r.oid, 'MEMBER'))
      AND (
        -- Any other role it can become brings that role's privileges, such as pg_read_all_data.
        r.rolname <> current_user
        OR r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication
        OR r.rolname = 'continuityos_migrator'
        OR has_schema_privilege(r.oid, 'continuityos', 'CREATE')
        OR has_database_privilege(r.oid, current_database(), 'CREATE')
        -- A grant on a protected setting, such as session_replication_role.
        OR EXISTS (
          SELECT FROM pg_parameter_acl AS p, aclexplode(p.paracl) AS g
          WHERE g.grantee IN (r.oid, 0)
        )
        OR EXISTS (
          SELECT FROM pg_namespace AS n
          WHERE n.nspname = 'continuityos' AND n.nspowner = r.oid
        )
        OR EXISTS (
          SELECT FROM pg_class AS c
          WHERE c.relnamespace = 'continuityos'::regnamespace AND c.relowner = r.oid
        )
        OR EXISTS (
          SELECT FROM pg_proc AS f
          WHERE f.pronamespace = 'continuityos'::regnamespace AND f.proowner = r.oid
        )
        OR EXISTS (
          SELECT FROM pg_type AS t
          WHERE t.typnamespace = 'continuityos'::regnamespace AND t.typowner = r.oid
        )
      )
  ) AS restricted`;

function observePool(pool: pg.Pool, meter: Meter): void {
  const name = { "db.client.connection.pool.name": "control-api" };
  meter
    .createObservableUpDownCounter("db.client.connection.count", {
      description: "Database connections by state",
      unit: "{connection}",
    })
    .addCallback((result) => {
      const state = "db.client.connection.state";
      result.observe(pool.idleCount, { ...name, [state]: "idle" });
      result.observe(pool.totalCount - pool.idleCount, {
        ...name,
        [state]: "used",
      });
    });
  meter
    .createObservableUpDownCounter("db.client.connection.pending_requests", {
      description: "Requests waiting for a database connection",
      unit: "{request}",
    })
    .addCallback((result) => result.observe(pool.waitingCount, name));
}

/**
 * True when a statement broke the named unique constraint. Check the constraint, not a prior read:
 * two transactions can both read that a value is free.
 */
export function violatesUnique(error: unknown, constraint: string): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === constraint
  );
}

/** Connection loss and timeouts become retryable 503 errors. Everything else is unexpected. */
function translateError(error: unknown): unknown {
  if (error instanceof AppError || !(error instanceof Error)) return error;
  const code = "code" in error ? String(error.code) : "";
  // 57014: statement timeout. 55P03: lock timeout. 25P03: idle transaction timeout.
  if (["57014", "55P03", "25P03"].includes(code))
    return new AppError("PROCESSING_TIMEOUT", { cause: error });
  // Class 08: connection. 57P0x: server shutdown. 53300: too many connections.
  if (
    /^(?:08...|57P0.|53300|ECONN[A-Z]+|ENOTFOUND|EPIPE|ETIMEDOUT)$/.test(
      code,
    ) ||
    /^(?:Connection terminated|timeout exceeded when trying to connect)/.test(
      error.message,
    )
  )
    return new AppError("SERVICE_UNAVAILABLE", { cause: error });
  return error;
}
