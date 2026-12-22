import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readRootEnv } from "./root-env.ts";

/**
 * Builds and runs a program of the ingestion-gateway module with only its own settings from .env. Each refuses to
 * start if another process's database credentials reach it (ADR-0008, section 5), and .env holds all of them.
 * Usage: node scripts/go-service.ts gateway|relay
 */
const SETTINGS = {
  gateway: "settings.json",
  relay: "relay-settings.json",
} as const;
const name = process.argv[2] as keyof typeof SETTINGS;
if (!Object.hasOwn(SETTINGS, name)) {
  console.error(`Usage: go-service.ts ${Object.keys(SETTINGS).join("|")}`);
  process.exit(2);
}

const service = fileURLToPath(
  new URL("../services/ingestion-gateway/", import.meta.url),
);
const keys: string[] = JSON.parse(
  readFileSync(`${service}internal/config/${SETTINGS[name]}`, "utf8"),
);

const build = spawnSync("go", ["build", "-o", `bin/${name}`, `./cmd/${name}`], {
  cwd: service,
  stdio: "inherit",
});
if (build.error) {
  console.error("Cannot run go. Is it installed? See `make doctor`.");
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const child = spawn(`${service}bin/${name}`, [], {
  env: { PATH: process.env.PATH, TZ: "UTC", ...readRootEnv(keys) },
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
// A program stopped by SIGINT or SIGTERM exits normally; any other signal is a failure.
child.on("exit", (code, signal) =>
  process.exit(code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1)),
);
