import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // Integration tests share the local Redis and Keycloak; each file uses its own key prefix.
    testTimeout: 30_000,
  },
});
