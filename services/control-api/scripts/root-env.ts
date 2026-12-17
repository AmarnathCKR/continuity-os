import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

/**
 * Returns only the named settings from the repository's .env, because that file also holds
 * administrator credentials. Real environment variables take precedence, as they do in CI.
 */
export function readRootEnv(keys: readonly string[]): Record<string, string> {
  let file: NodeJS.Dict<string>;
  try {
    file = parseEnv(
      readFileSync(new URL("../../../.env", import.meta.url), "utf8"),
    );
  } catch {
    file = {};
  }
  const settings: Record<string, string> = {};
  for (const key of keys) {
    const value = process.env[key] ?? file[key];
    if (value !== undefined) settings[key] = value;
  }
  return settings;
}
