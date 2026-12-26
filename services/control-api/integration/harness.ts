import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { metrics } from "@opentelemetry/api";
import pg from "pg";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { migrate } from "../scripts/migrations.ts";
import { type Config, loadConfig } from "../src/config.ts";
import { TenantDatabase } from "../src/database.ts";
import { TEST_ENV } from "../src/testing.ts";

const BOOTSTRAP_SQL = readFileSync(
  new URL(
    "../../../infrastructure/compose/postgres/02-database.sql",
    import.meta.url,
  ),
  "utf8",
);

export interface TestDatabase {
  /** The role that the API uses. Assertions about isolation must use this one. */
  readonly appUrl: string;
  readonly migratorUrl: string;
  readonly adminUrl: string;
  readonly config: Config;
  /** Runs one transaction as the runtime role, with optional context settings. */
  asApp<T>(
    context: Record<string, string>,
    run: (client: pg.ClientBase) => Promise<T>,
  ): Promise<T>;
  /** Runs one transaction as an ingestion role, logged in with its own password. */
  asRole<T>(
    role: IngestionRole,
    context: Record<string, string>,
    run: (client: pg.ClientBase) => Promise<T>,
  ): Promise<T>;
  readonly roleUrls: Readonly<Record<IngestionRole, string>>;
  open(overrides?: Record<string, string>): TenantDatabase;
  drop(): Promise<void>;
}

export type IngestionRole =
  | "continuityos_ingest"
  | "continuityos_relay"
  | "continuityos_worker"
  | "continuityos_evaluator";

/** Creates an empty, migrated database that only the calling test file uses. */
export async function createTestDatabase(): Promise<TestDatabase> {
  const env = readRootEnv([
    "POSTGRES_HOST",
    "POSTGRES_PORT",
    "POSTGRES_USER",
    "POSTGRES_PASSWORD",
    "DATABASE_URL",
    "DATABASE_MIGRATOR_URL",
    "INGEST_DATABASE_URL",
    "RELAY_DATABASE_URL",
    "WORKER_DATABASE_URL",
    "EVALUATOR_DATABASE_URL",
  ]);
  for (const key of [
    "DATABASE_URL",
    "DATABASE_MIGRATOR_URL",
    "INGEST_DATABASE_URL",
    "RELAY_DATABASE_URL",
    "WORKER_DATABASE_URL",
    "EVALUATOR_DATABASE_URL",
  ] as const)
    if (!env[key])
      throw new Error(
        `${key} is missing from .env. Run make setup, then make db-bootstrap.`,
      );
  const name = `continuityos_test_${randomBytes(6).toString("hex")}`;
  const admin = new URL("postgresql://localhost");
  admin.hostname = env.POSTGRES_HOST ?? "localhost";
  admin.port = env.POSTGRES_PORT ?? "5432";
  admin.username = env.POSTGRES_USER ?? "";
  admin.password = env.POSTGRES_PASSWORD ?? "";
  const on = (url: string | URL, database: string) => {
    const result = new URL(url);
    result.pathname = `/${database}`;
    return result.href;
  };
  const maintenanceUrl = on(admin, "postgres");
  const adminUrl = on(admin, name);
  const appUrl = on(env.DATABASE_URL ?? "", name);
  const migratorUrl = on(env.DATABASE_MIGRATOR_URL ?? "", name);
  const roleUrls = {
    continuityos_ingest: on(env.INGEST_DATABASE_URL ?? "", name),
    continuityos_relay: on(env.RELAY_DATABASE_URL ?? "", name),
    continuityos_worker: on(env.WORKER_DATABASE_URL ?? "", name),
    continuityos_evaluator: on(env.EVALUATOR_DATABASE_URL ?? "", name),
  };

  await query(maintenanceUrl, `CREATE DATABASE ${name} TEMPLATE template0`);
  const drop = () =>
    query(maintenanceUrl, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  try {
    await query(adminUrl, BOOTSTRAP_SQL);
    await migrate(migratorUrl, "up");
    // Run as any stronger role, every isolation test would be meaningless.
    const [role] = await query<{ name: string; privileged: boolean }>(
      appUrl,
      `SELECT rolname AS name, rolsuper OR rolbypassrls AS privileged
       FROM pg_roles WHERE rolname = current_user`,
    );
    assert.deepEqual(role, { name: "continuityos_app", privileged: false });
  } catch (error) {
    await drop();
    throw error;
  }

  const config = loadConfig({ ...TEST_ENV, DATABASE_URL: appUrl });
  return {
    appUrl,
    migratorUrl,
    adminUrl,
    config,
    asApp: (context, run) => inTransaction(appUrl, context, run),
    asRole: (role, context, run) => inTransaction(roleUrls[role], context, run),
    roleUrls,
    open: (overrides = {}) =>
      new TenantDatabase(
        loadConfig({ ...TEST_ENV, DATABASE_URL: appUrl, ...overrides }),
        { meter: metrics.getMeter("test"), onIdleError: () => {} },
      ),
    async drop() {
      await drop();
    },
  };
}

export async function query<T extends object>(
  url: string,
  sql: string,
  values?: unknown[],
): Promise<T[]> {
  const client = new pg.Client({
    connectionString: url,
    options: "-c search_path=continuityos",
  });
  await client.connect();
  try {
    return (await client.query<T & pg.QueryResultRow>(sql, values)).rows;
  } finally {
    await client.end();
  }
}

export async function inTransaction<T>(
  url: string,
  context: Record<string, string>,
  run: (client: pg.ClientBase) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: url,
    options: "-c search_path=continuityos",
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const [key, value] of Object.entries(context)) {
      await client.query("SELECT set_config($1, $2, true)", [key, value]);
    }
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } finally {
    await client.end();
  }
}

export interface Tenant {
  readonly tenantId: string;
  readonly userId: string;
}

/** Creates an organization and its owner through the runtime role, as the API will. */
export async function seedTenant(
  database: TestDatabase,
  name: string,
): Promise<Tenant> {
  const [ids] = await query<Tenant>(
    database.appUrl,
    `SELECT uuidv7() AS "tenantId", uuidv7() AS "userId"`,
  );
  assert.ok(ids);
  await database.asApp(
    {
      "app.tenant_id": ids.tenantId,
      "app.oidc_issuer": "https://issuer.test",
      "app.oidc_subject": name,
    },
    async (client) => {
      await client.query(
        `INSERT INTO users (id, oidc_issuer, oidc_subject, email)
         VALUES ($1, 'https://issuer.test', $2, $3)`,
        [ids.userId, name, `${name}@example.test`],
      );
      await client.query(
        "INSERT INTO organizations (id, name, slug) VALUES ($1, $2, $2)",
        [ids.tenantId, name],
      );
      await client.query(
        "INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')",
        [ids.tenantId, ids.userId],
      );
    },
  );
  return ids;
}
