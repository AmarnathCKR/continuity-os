import { defineConfig, devices } from "@playwright/test";

/**
 * The Milestone 1 journey across the whole local stack: the console's production build, the control
 * API, Keycloak, PostgreSQL and Redis. Needs `make infra-up migrate keycloak-bootstrap` and a console
 * build; `make test-e2e` does the build. WebKit is left out: it refuses the console's cookies on
 * plain HTTP (apps/console/README.md).
 */
const root = new URL("../..", import.meta.url).pathname;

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
      command: "node services/control-api/scripts/dev.ts --once",
      cwd: root,
      url: "http://127.0.0.1:8080/api/v1/health/ready",
      // Never test a server someone left running, possibly with other code.
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "node apps/console/scripts/next.ts start",
      cwd: root,
      url: "http://localhost:3000/auth/session",
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
