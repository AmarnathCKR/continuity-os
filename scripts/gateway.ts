import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readRootEnv } from "./root-env.ts";

/**
 * Builds and runs the ingestion gateway with only its own settings from .env. The gateway refuses to
 * start if another process's database credentials reach it (ADR-0008, section 5), and .env holds
 * all of them.
 */
const service = fileURLToPath(
  new URL("../services/ingestion-gateway/", import.meta.url),
);
const keys: string[] = JSON.parse(
  readFileSync(`${service}internal/config/settings.json`, "utf8"),
);

const build = spawnSync("go", ["build", "-o", "bin/gateway", "./cmd/gateway"], {
  cwd: service,
  stdio: "inherit",
});
if (build.error) {
  console.error("Cannot run go. Is it installed? See `make doctor`.");
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const child = spawn(`${service}bin/gateway`, [], {
  env: { PATH: process.env.PATH, TZ: "UTC", ...readRootEnv(keys) },
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
// A gateway stopped by SIGINT or SIGTERM exits normally; any other signal is a failure.
child.on("exit", (code, signal) =>
  process.exit(code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1)),
);
