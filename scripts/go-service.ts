import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readRootEnv } from "./root-env.ts";

/**
 * Builds and runs a Go program with only its own settings from .env. Each refuses to start if another process's
 * database credentials reach it (ADR-0008, section 5), and .env holds all of them.
 * Usage: node scripts/go-service.ts gateway|relay|worker|dlq-replay [arguments for dlq-replay]
 */
const PROGRAMS = {
  gateway: {
    module: "ingestion-gateway",
    program: "gateway",
    settings: "settings.json",
    args: [],
  },
  relay: {
    module: "ingestion-gateway",
    program: "relay",
    settings: "relay-settings.json",
    args: [],
  },
  worker: {
    module: "event-worker",
    program: "worker",
    settings: "settings.json",
    args: [],
  },
  "dlq-replay": {
    module: "event-worker",
    program: "worker",
    settings: "replay-settings.json",
    args: ["dlq-replay", ...process.argv.slice(3)],
  },
} as const;
const name = process.argv[2] as keyof typeof PROGRAMS;
if (!Object.hasOwn(PROGRAMS, name)) {
  console.error(`Usage: go-service.ts ${Object.keys(PROGRAMS).join("|")}`);
  process.exit(2);
}

const { module, program, settings, args } = PROGRAMS[name];
const service = fileURLToPath(
  new URL(`../services/${module}/`, import.meta.url),
);
const keys: string[] = JSON.parse(
  readFileSync(`${service}internal/config/${settings}`, "utf8"),
);

const build = spawnSync(
  "go",
  ["build", "-o", `bin/${program}`, `./cmd/${program}`],
  {
    cwd: service,
    stdio: "inherit",
  },
);
if (build.error) {
  console.error("Cannot run go. Is it installed? See `make doctor`.");
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const child = spawn(`${service}bin/${program}`, args, {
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
