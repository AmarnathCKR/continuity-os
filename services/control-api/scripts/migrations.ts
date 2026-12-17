import { runner } from "node-pg-migrate";
import pg from "pg";

const DIRECTORY = new URL("../migrations", import.meta.url).pathname;

/** Returns the names of the migrations that ran. All of them succeed, or none do. */
export async function migrate(
  databaseUrl: string,
  direction: "up" | "down",
  count?: number,
): Promise<string[]> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
  });
  await client.connect();
  try {
    // A superuser would own the tables and hide missing grants and policies (ADR-0004).
    const { rows } = await client.query<{ privileged: boolean }>(
      `SELECT rolsuper OR rolbypassrls AS privileged
       FROM pg_roles WHERE rolname = current_user`,
    );
    if (rows[0]?.privileged !== false) {
      throw new Error("Migrations must not run as a privileged database role.");
    }
    const applied = await runner({
      dbClient: client,
      dir: DIRECTORY,
      direction,
      ...(count !== undefined && { count }),
      migrationsSchema: "continuityos",
      migrationsTable: "schema_migrations",
      checkOrder: true,
      singleTransaction: true,
      advisoryLockMode: "wait",
      log: () => {},
    });
    return applied.map((migration) => migration.name);
  } finally {
    await client.end();
  }
}
