import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { CONFIG_KEYS } from "../src/config.ts";

// The root .env also holds administrator credentials, so pass on only what the API declares.
process.chdir(new URL("..", import.meta.url).pathname);

let settings: NodeJS.Dict<string>;
try {
  settings = parseEnv(readFileSync("../../.env", "utf8"));
} catch {
  console.error("Cannot read .env in the repository root. Run `make setup`.");
  process.exit(1);
}

const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, TZ: "UTC" };
for (const key of CONFIG_KEYS) {
  if (settings[key] !== undefined) env[key] = settings[key];
}

const child = spawn(process.execPath, ["--watch", "src/main.ts"], {
  env,
  stdio: "inherit",
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code) => process.exit(code ?? 0));
