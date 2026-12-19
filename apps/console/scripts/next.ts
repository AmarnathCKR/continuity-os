import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { CONFIG_KEYS } from "../src/server/config.ts";

/**
 * Runs Next.js with only the console's own settings from the repository's .env, which also holds
 * database and administrator credentials. Next.js telemetry is switched off: it would contact Vercel.
 */
const [command = "dev", ...rest] = process.argv.slice(2);
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const { WEB_PORT = "3000" } = readRootEnv(["WEB_PORT"]);
const serving = command === "dev" || command === "start";

const child = spawn(
  process.execPath,
  [
    next,
    command,
    ...(serving ? ["--hostname", "127.0.0.1", "--port", WEB_PORT] : []),
    ...rest,
  ],
  {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      PATH: process.env.PATH,
      TZ: "UTC",
      // The value Next.js itself chooses for each command.
      NODE_ENV: command === "dev" ? "development" : "production",
      NEXT_TELEMETRY_DISABLED: "1",
      ...readRootEnv(CONFIG_KEYS),
    },
    stdio: "inherit",
  },
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code) => process.exit(code ?? 0));
