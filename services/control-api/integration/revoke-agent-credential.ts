import { metrics } from "@opentelemetry/api";
import { loadConfig } from "../src/config.ts";
import { TenantDatabase } from "../src/database.ts";
import { revokeAgentCredential } from "../src/modules/credentials/credentials.ts";
import { TEST_ENV } from "../src/testing.ts";

/**
 * Revokes an agent credential through the control API's own code, so the ingestion gateway's
 * integration tests can race a revocation against batches holding the credential's lock (ADR-0008,
 * section 2). Test databases only: it reads TEST_APP_DATABASE_URL, which `make test-integration` sets.
 * Usage: node integration/revoke-agent-credential.ts <organization-id> <credential-id> <user-id>
 */
const [organizationId, credentialId, userId] = process.argv.slice(2);
const url = process.env.TEST_APP_DATABASE_URL;
if (!organizationId || !credentialId || !userId || !url) {
  console.error(
    "Usage: TEST_APP_DATABASE_URL=… revoke-agent-credential.ts <organization-id> <credential-id> <user-id>",
  );
  process.exit(2);
}
const database = new TenantDatabase(
  loadConfig({ ...TEST_ENV, DATABASE_URL: url }),
  { meter: metrics.getMeter("test"), onIdleError: () => {} },
);
try {
  const revoked = await revokeAgentCredential(
    database,
    { userId, requestId: crypto.randomUUID() },
    organizationId,
    credentialId,
  );
  console.log(JSON.stringify({ status: revoked.status }));
} finally {
  await database.close();
}
