import { describe, expect, test } from "vitest";
import { ConfigError, loadConfig } from "./config.ts";

const VALID = {
  APP_ENV: "local",
  CONSOLE_URL: "http://localhost:3000",
  CONTROL_API_BASE_URL: "http://127.0.0.1:8080/api/v1",
  REQUEST_TIMEOUT_MS: "10000",
  OIDC_ISSUER_URL: "http://localhost:8081/realms/continuityos",
  OIDC_CLIENT_ID: "continuityos-console",
  OIDC_CLIENT_SECRET: "client-secret-for-tests",
  OIDC_REDIRECT_URI: "http://localhost:3000/auth/callback",
  REDIS_URL: "redis://localhost:6379",
  REDIS_KEY_PREFIX: "continuityos:",
  SESSION_ENCRYPTION_KEY: "k".repeat(43),
  SESSION_IDLE_MINUTES: "30",
  SESSION_ABSOLUTE_HOURS: "10",
};

/** The names of the settings that fail, or [] if the configuration loads. */
function invalid(change: Record<string, string>): readonly string[] {
  try {
    loadConfig({ ...VALID, ...change });
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.settings;
    throw error;
  }
}

describe("configuration", () => {
  test("the local settings load", () => {
    expect(invalid({})).toEqual([]);
  });

  test.each([
    ["SESSION_ENCRYPTION_KEY", "change_me_session_encryption_key"],
    ["SESSION_PREVIOUS_ENCRYPTION_KEY", "change_me_session_encryption_key"],
    ["OIDC_CLIENT_SECRET", "change_me_oidc_client"],
  ])("%s refuses the published placeholder", (name, value) => {
    expect(invalid({ [name]: value })).toEqual([name]);
  });

  test.each([
    ["REDIS_URL", "redis://redis.example:6379"],
    ["CONTROL_API_BASE_URL", "http://api.example/api/v1"],
    ["OIDC_REDIRECT_URI", "http://localhost:4000/auth/callback"],
  ])("%s refuses %s", (name, value) => {
    expect(invalid({ [name]: value })).toEqual([name]);
  });

  test("encrypted connections may leave this machine", () => {
    expect(
      invalid({
        REDIS_URL: "rediss://redis.example:6380",
        CONTROL_API_BASE_URL: "https://api.example/api/v1",
      }),
    ).toEqual([]);
  });

  test("errors name settings, never their values", () => {
    expect(() =>
      loadConfig({ ...VALID, OIDC_CLIENT_SECRET: "change_me_oidc_client" }),
    ).toThrow(/^Missing or invalid settings: OIDC_CLIENT_SECRET$/);
  });
});
