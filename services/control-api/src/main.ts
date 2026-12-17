import { buildApp } from "./app.ts";
import { createTokenVerifier } from "./auth/token-verifier.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { DatabaseStartupError, TenantDatabase } from "./database.ts";
import { resolveUser } from "./modules/users/users.ts";
import { createTelemetry } from "./telemetry.ts";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const telemetry = createTelemetry(config);
  const database = new TenantDatabase(config, {
    meter: telemetry.meter,
    onIdleError: (error) =>
      app.log.warn({ err: error }, "database connection lost"),
  });
  const app = await buildApp({
    config,
    telemetry,
    dependencies: {
      checkReadiness: () => database.ping(),
      verifyToken: createTokenVerifier(config),
      resolveUser: (principal) => resolveUser(database, principal),
      database,
    },
  });
  // Before accepting requests: an unsafe role would silently disable tenant isolation.
  await database.assertRestrictedRole();

  const stop = async (signal: NodeJS.Signals) => {
    app.log.info({ signal }, "shutting down");
    // Do not let a stuck connection keep the process alive.
    setTimeout(() => process.exit(1), config.REQUEST_TIMEOUT_MS).unref();
    await app.close();
    await database.close();
    await telemetry.shutdown();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  await app.listen({
    host: config.CONTROL_API_HOST,
    port: config.CONTROL_API_PORT,
  });
}

main().catch((error: unknown) => {
  console.error(
    error instanceof ConfigError || error instanceof DatabaseStartupError
      ? `control-api did not start. ${error.message}`
      : error,
  );
  process.exit(1);
});
