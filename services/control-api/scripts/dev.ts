import { spawn } from "node:child_process";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { CONFIG_KEYS } from "../src/config.ts";

/** With --once, runs without restarting on changes, as the end-to-end tests need. */
const once = process.argv.includes("--once");
const child = spawn(
  process.execPath,
  [...(once ? [] : ["--watch"]), "src/main.ts"],
  {
    cwd: new URL("..", import.meta.url).pathname,
    env: { PATH: process.env.PATH, TZ: "UTC", ...readRootEnv(CONFIG_KEYS) },
    stdio: "inherit",
  },
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code) => process.exit(code ?? 0));
