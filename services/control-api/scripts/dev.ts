import { spawn } from "node:child_process";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { CONFIG_KEYS } from "../src/config.ts";

const child = spawn(process.execPath, ["--watch", "src/main.ts"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: { PATH: process.env.PATH, TZ: "UTC", ...readRootEnv(CONFIG_KEYS) },
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code) => process.exit(code ?? 0));
