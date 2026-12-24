import { defineConfig, devices } from "@playwright/test";
import { readRootEnv } from "../../scripts/root-env.ts";

/**
 * The journeys across the whole local stack: the console's production build, the control API, the ingestion
 * gateway, the relay, the event worker, Keycloak, PostgreSQL, Redis and Kafka. `make test-e2e` builds the
 * console and starts this through scripts/run.ts, which gives it a database and topics of its own. WebKit is
 * left out: it refuses the console's cookies on plain HTTP (apps/console/README.md).
 */
const { env } = process;
const separate =
  ["APP", "INGEST", "RELAY", "WORKER"].every((role) => {
    const used = env[role === "APP" ? "DATABASE_URL" : `${role}_DATABASE_URL`];
    return used && used === env[`TEST_${role}_DATABASE_URL`];
  }) &&
  [
    env.KAFKA_TOPIC_EVENTS,
    env.KAFKA_TOPIC_DEAD_LETTER,
    env.KAFKA_CONSUMER_GROUP,
  ].every((name) => name?.startsWith("continuityos-e2e-"));
// Without scripts/run.ts the servers would take these from .env, and write to the developer's own data.
if (!separate)
  throw new Error(
    "Run `make test-e2e`: the journeys need a database and topics of their own.",
  );

const root = new URL("../..", import.meta.url).pathname;
const { INGEST_PORT = "8090" } = readRootEnv(["INGEST_PORT"]);
const server = {
  cwd: root,
  // Never test a server someone left running, possibly with other code.
  reuseExistingServer: false,
  timeout: 60_000,
  // The Go programs run under a script, which passes the signal on.
  gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
} as const;

export default defineConfig({
  testDir: "tests",
  timeout: 90_000,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:3000", trace: "off" },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    { name: "firefox", use: devices["Desktop Firefox"] },
  ],
  webServer: [
    {
      ...server,
      name: "api",
      command: "node services/control-api/scripts/dev.ts --once",
      url: "http://127.0.0.1:8080/api/v1/health/ready",
    },
    {
      ...server,
      name: "console",
      command: "node apps/console/scripts/next.ts start",
      url: "http://localhost:3000/auth/session",
    },
    {
      ...server,
      name: "gateway",
      command: "node scripts/go-service.ts gateway",
      url: `http://127.0.0.1:${INGEST_PORT}/health/ready`,
    },
    // These two listen on nothing, so their logs say when they are ready.
    {
      ...server,
      name: "relay",
      command: "node scripts/go-service.ts relay",
      wait: { stdout: /"msg":"leading"/ },
    },
    {
      ...server,
      name: "worker",
      command: "node scripts/go-service.ts worker",
      wait: { stdout: /"msg":"reading the stream"/ },
    },
  ],
});
