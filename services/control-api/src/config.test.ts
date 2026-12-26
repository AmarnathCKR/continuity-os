import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { CONFIG_KEYS, ConfigError, loadConfig } from "./config.ts";
import { TEST_ENV } from "./testing.ts";

const SECRET = "do-not-print-me";

test("valid settings load, and nothing is exported by default", () => {
  const config = loadConfig(TEST_ENV);
  assert.equal(config.CONTROL_API_PORT, 8080);
  assert.equal(config.OTEL_TRACES_EXPORTER, "none");
  assert.equal(config.OTEL_METRICS_EXPORTER, "none");
});

test("every missing setting is reported at once", () => {
  assert.throws(
    () => loadConfig({}),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.settings, [
        "AGENT_CREDENTIAL_TTL_DAYS",
        "APP_ENV",
        "APP_VERSION",
        "CONTROL_API_BASE_PATH",
        "CONTROL_API_HOST",
        "CONTROL_API_PORT",
        "CURSOR_SIGNING_KEY",
        "DATABASE_URL",
        "DB_POOL_MAX",
        "DB_POOL_MIN",
        "DB_STATEMENT_TIMEOUT_MS",
        "IDEMPOTENCY_KEY_RETENTION_HOURS",
        "INVITATION_TTL_HOURS",
        "LOG_LEVEL",
        "OIDC_AUDIENCE",
        "OIDC_CLIENT_ID",
        "OIDC_ISSUER_URL",
        "OIDC_JWKS_URL",
        "REQUEST_TIMEOUT_MS",
        "TENANT_MAX_ACTIVE_CONTRACTS",
        "TENANT_MAX_REGISTERED_SERVICES",
      ]);
      return true;
    },
  );
});

for (const [setting, value] of [
  ["APP_ENV", "production"],
  ["CONTROL_API_PORT", ""],
  ["CONTROL_API_PORT", "70000"],
  ["AGENT_CREDENTIAL_TTL_DAYS", "0"],
  ["AGENT_CREDENTIAL_TTL_DAYS", "366"],
  ["CONTROL_API_BASE_PATH", "/api/v1/"],
  ["REQUEST_TIMEOUT_MS", "0"],
  ["OTEL_TRACES_EXPORTER", "otlp"],
  ["DATABASE_URL", "not a url"],
  ["CURSOR_SIGNING_KEY", "too-short"],
  ["IDEMPOTENCY_KEY_RETENTION_HOURS", "0"],
  ["OIDC_JWKS_URL", "http://keys.example.test/certs"],
  ["OIDC_ISSUER_URL", "file:///etc/passwd"],
  ["DATABASE_URL", "http://localhost/db"],
] as const) {
  test(`${setting}="${value}" is rejected`, () => {
    assert.throws(() => loadConfig({ ...TEST_ENV, [setting]: value }), {
      settings: [setting],
    });
  });
}

test("no credential is among the settings the process receives", () => {
  for (const key of CONFIG_KEYS) {
    assert.doesNotMatch(key, /PASSWORD|SECRET|POSTGRES|MIGRAT|KEYCLOAK/);
  }
});

test("invalid configuration stops startup without printing values", () => {
  const result = spawnSync(process.execPath, ["src/main.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...TEST_ENV,
      LOG_LEVEL: SECRET,
      CONTROL_API_PORT: SECRET,
      DATABASE_URL: SECRET,
    },
    encoding: "utf8",
    timeout: 20_000,
  });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1);
  assert.match(output, /settings: CONTROL_API_PORT, DATABASE_URL, LOG_LEVEL/);
  assert.ok(!output.includes(SECRET));
});
