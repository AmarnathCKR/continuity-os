import { buildApp } from "./app.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { createTelemetry } from "./telemetry.ts";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const telemetry = createTelemetry(config);
  const app = await buildApp({ config, telemetry });

  const stop = async (signal: NodeJS.Signals) => {
    app.log.info({ signal }, "shutting down");
    // Do not let a stuck connection keep the process alive.
    setTimeout(() => process.exit(1), config.REQUEST_TIMEOUT_MS).unref();
    await app.close();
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
    error instanceof ConfigError
      ? `control-api did not start. ${error.message}`
      : error,
  );
  process.exit(1);
});
