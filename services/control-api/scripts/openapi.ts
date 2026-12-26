import { readFileSync, writeFileSync } from "node:fs";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { TenantDatabase } from "../src/database.ts";
import { createTelemetry } from "../src/telemetry.ts";

const FILE = new URL("../../../docs/api/openapi.json", import.meta.url);

// Fixed settings, so that the document does not depend on the local environment.
const config = loadConfig({
  APP_ENV: "test",
  APP_VERSION: "0.0.0",
  LOG_LEVEL: "silent",
  CONTROL_API_HOST: "127.0.0.1",
  CONTROL_API_PORT: "8080",
  CONTROL_API_BASE_PATH: "/api/v1",
  REQUEST_TIMEOUT_MS: "10000",
  DATABASE_URL: "postgresql://unused@localhost/unused",
  DB_POOL_MIN: "0",
  DB_POOL_MAX: "1",
  DB_STATEMENT_TIMEOUT_MS: "1000",
  OIDC_ISSUER_URL: "http://localhost:8081/realms/continuityos",
  OIDC_JWKS_URL: "http://localhost:8081/unused",
  OIDC_AUDIENCE: "continuityos-api",
  OIDC_CLIENT_ID: "continuityos-console",
  CURSOR_SIGNING_KEY: "unused".padEnd(32, "-"),
  IDEMPOTENCY_KEY_RETENTION_HOURS: "24",
  INVITATION_TTL_HOURS: "72",
  AGENT_CREDENTIAL_TTL_DAYS: "90",
  TENANT_MAX_REGISTERED_SERVICES: "100",
  TENANT_MAX_ACTIVE_CONTRACTS: "100",
});
const telemetry = createTelemetry(config);
const app = await buildApp({
  config,
  telemetry,
  dependencies: {
    checkReadiness: async () => {},
    verifyToken: () => Promise.reject(new Error("unused")),
    resolveUser: () => Promise.reject(new Error("unused")),
    // Connects only when queried, which never happens here.
    database: new TenantDatabase(config, {
      meter: telemetry.meter,
      onIdleError: () => {},
    }),
  },
});
await app.ready();
const document = `${JSON.stringify(app.swagger(), null, 2)}\n`;
await app.close();
await telemetry.shutdown();

if (!process.argv.includes("--check")) {
  writeFileSync(FILE, document);
  console.log("Wrote docs/api/openapi.json");
} else if (read() !== document) {
  console.error("docs/api/openapi.json is out of date. Run `make openapi`.");
  process.exitCode = 1;
} else {
  console.log("docs/api/openapi.json is up to date.");
}

function read(): string {
  try {
    return readFileSync(FILE, "utf8");
  } catch {
    return "";
  }
}
