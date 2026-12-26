import { spawn } from "node:child_process";
import { createTestDatabase } from "../integration/harness.ts";

/**
 * Runs a command against a new, migrated test database, then drops it. Other services' integration
 * tests use it, so the control API's migrations stay the only way the schema is built (ADR-0007,
 * section 1). Usage: node scripts/with-test-database.ts <command> [args...]
 */
const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("Usage: with-test-database.ts <command> [args...]");
  process.exit(2);
}

const database = await createTestDatabase();
let code = 1;
try {
  code = await new Promise<number>((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      env: {
        ...process.env,
        TEST_ADMIN_DATABASE_URL: database.adminUrl,
        // Only for integration/revoke-agent-credential.ts, which runs the control API's revocation.
        TEST_APP_DATABASE_URL: database.appUrl,
        TEST_INGEST_DATABASE_URL: database.roleUrls.continuityos_ingest,
        TEST_RELAY_DATABASE_URL: database.roleUrls.continuityos_relay,
        TEST_WORKER_DATABASE_URL: database.roleUrls.continuityos_worker,
        TEST_EVALUATOR_DATABASE_URL: database.roleUrls.continuityos_evaluator,
      },
    });
    // SIGHUP: the terminal was closed.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.on(signal, () => child.kill(signal));
    child.once("error", reject);
    child.once("exit", (status) => resolve(status ?? 1));
  });
} finally {
  await database.drop();
}
process.exit(code);
