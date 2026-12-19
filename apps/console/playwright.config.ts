import { defineConfig, devices } from "@playwright/test";

/**
 * Browser checks for sign-in (ADR-0005). Local only: needs `make infra-up keycloak-bootstrap`, a
 * console build and `pnpm exec playwright install`. Runs Chromium, Firefox and WebKit (Safari's engine).
 */
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://localhost:3000", trace: "off" },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    { name: "firefox", use: devices["Desktop Firefox"] },
    { name: "webkit", use: devices["Desktop Safari"] },
  ],
  webServer: {
    command: "node scripts/next.ts start",
    url: "http://localhost:3000/auth/session",
    // Never test a development server by accident.
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
