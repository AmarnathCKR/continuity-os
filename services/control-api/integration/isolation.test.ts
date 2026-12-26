import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql } from "kysely";
import { AppError } from "../src/errors.ts";
import {
  createTestDatabase,
  inTransaction,
  query,
  seedTenant,
  type Tenant,
  type TestDatabase,
} from "./harness.ts";
import { findIsolationProblems } from "./isolation-catalog.ts";

let database: TestDatabase;
let a: Tenant;
let b: Tenant;

before(async () => {
  database = await createTestDatabase();
  a = await seedTenant(database, "tenant-a");
  b = await seedTenant(database, "tenant-b");
});
after(() => database?.drop());

const DENIED = { code: "42501" };
const tenant = (scope: Tenant) => ({
  "app.tenant_id": scope.tenantId,
  "app.user_id": scope.userId,
});
const count = async (context: Record<string, string>, table: string) =>
  database.asApp(context, async (client) => {
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ${table}`,
    );
    return rows[0].n as number;
  });

test("every table follows the isolation rules", async () => {
  assert.deepEqual(await findIsolationProblems(database), []);
});

test("the isolation rules detect unsafe tables", async () => {
  const unsafe = await createTestDatabase();
  try {
    await query(
      unsafe.migratorUrl,
      `CREATE TABLE unprotected (tenant_id uuid);
       CREATE TABLE not_forced (
         tenant_id uuid NOT NULL, membership_id uuid REFERENCES memberships (id)
       );
       ALTER TABLE not_forced ENABLE ROW LEVEL SECURITY;
       CREATE POLICY anyone ON not_forced USING (true);
       CREATE POLICY add_any ON not_forced FOR INSERT WITH CHECK (true);
       GRANT DELETE ON not_forced TO continuityos_app;
       CREATE TABLE no_tenant (id uuid);
       CREATE FUNCTION elevated() RETURNS int LANGUAGE sql SECURITY DEFINER RETURN 1;
       GRANT SELECT ON schema_migrations TO continuityos_app;

       -- A second cross-tenant policy, and the named exceptions widened.
       CREATE POLICY second_exception ON event_outbox FOR SELECT TO continuityos_worker USING (true);
       CREATE POLICY tenant_or_anything ON projects
         USING (tenant_id = current_tenant_id() OR true);
       ALTER POLICY tenant_isolation ON agent_credentials TO public;
       ALTER POLICY worker_only ON consumer_attempts TO public;
       ALTER POLICY by_agent_token_hash ON agent_credentials
         USING (current_tenant_id() IS NULL OR token_hash IS NOT NULL);

       -- Grants beyond ADR-0008, section 5, and one taken away.
       GRANT UPDATE (type) ON event_inbox TO continuityos_worker;
       GRANT TRUNCATE ON event_inbox TO PUBLIC;
       GRANT DELETE ON event_outbox TO continuityos_ingest;
       GRANT SELECT (data) ON event_inbox TO continuityos_relay;
       GRANT INSERT ON event_outbox TO continuityos_relay;
       GRANT UPDATE (tenant_id) ON event_outbox TO continuityos_relay;
       REVOKE INSERT ON event_outbox FROM continuityos_ingest;
       GRANT SELECT ON correlation_summaries TO continuityos_app WITH GRANT OPTION;

       -- Ways around row-level security, and a relay policy that does more than read.
       CREATE VIEW owner_rights AS SELECT id FROM organizations;
       CREATE MATERIALIZED VIEW snapshot AS SELECT id FROM organizations;
       DROP POLICY relay_reads_events ON event_inbox;
       CREATE POLICY relay_reads_events ON event_inbox USING (true);

       -- The evaluator's exception widened, a consumer policy loosened, and contract rules broken.
       ALTER POLICY evaluator_finds_deadlines ON contract_deadlines USING (true);
       DROP POLICY evaluator_claims_deadlines ON contract_deadlines;
       CREATE POLICY evaluator_claims_deadlines ON contract_deadlines TO continuityos_evaluator
         USING (current_tenant_id() IS NULL);
       DROP POLICY own_consumer ON processed_events;
       CREATE POLICY own_consumer ON processed_events FOR SELECT USING (true);
       ALTER POLICY own_consumer ON consumer_attempts TO continuityos_worker;
       ALTER TABLE invariant_evaluations DISABLE TRIGGER invariant_evaluations_insert_only;
       DROP TRIGGER contract_deadlines_claim_only ON contract_deadlines;
       CREATE POLICY anything_else ON consumer_attempts TO continuityos_relay USING (true);
       CREATE POLICY worker_reads_versions ON contract_versions FOR SELECT TO continuityos_worker
         USING (tenant_id = current_tenant_id());
       GRANT SELECT ON contract_key_secrets TO continuityos_worker;
       GRANT UPDATE (result) ON invariant_evaluations TO continuityos_evaluator;
       GRANT INSERT ON contracts TO continuityos_evaluator;`,
    );
    await query(
      unsafe.adminUrl,
      "CREATE TABLE superuser_owned (tenant_id uuid NOT NULL)",
    );
    const problems = await findIsolationProblems(unsafe);
    for (const expected of [
      "unprotected: row-level security is not enabled",
      "unprotected: no policy",
      "unprotected: tenant_id can be null",
      "not_forced: row-level security is not forced",
      "not_forced: policy anyone ignores the tenant",
      "not_forced: policy add_any ignores the tenant",
      "not_forced: runtime role has DELETE",
      "not_forced: foreign key not_forced_membership_id_fkey can cross tenants",
      "no_tenant: no tenant_id column",
      "elevated: function runs with its owner's privileges",
      "schema_migrations: runtime role has access",
      "superuser_owned: wrong owner",
      "event_outbox: policy second_exception ignores the tenant",
      "projects: policy tenant_or_anything ignores the tenant",
      "event_inbox: policy relay_reads_events must apply to continuityos_relay only",
      "agent_credentials: policy tenant_isolation must apply to continuityos_app only",
      "consumer_attempts: policy worker_only must apply to continuityos_worker only",
      "consumer_attempts: policy anything_else is not a reviewed policy",
      "contract_deadlines: policy evaluator_finds_deadlines must apply only while no tenant is set",
      "contract_deadlines: policy evaluator_claims_deadlines has the wrong command",
      "processed_events: policy own_consumer must be restrictive",
      "processed_events: policy own_consumer has the wrong command",
      "processed_events: policy own_consumer must compare the consumer with current_consumer()",
      "consumer_attempts: policy own_consumer must apply to every role",
      "invariant_evaluations.invariant_evaluations_insert_only: trigger is missing or not always enabled",
      "contract_deadlines.contract_deadlines_claim_only: trigger is missing or not always enabled",
      "contract_versions: policy worker_reads_versions is not a reviewed policy",
      "continuityos_worker can read key secrets",
      "continuityos_evaluator can change results",
      "continuityos_evaluator can write contracts",
      "agent_credentials: policy by_agent_token_hash must apply only before a tenant is set",
      "unexpected grant: continuityos_worker UPDATE event_inbox(type)",
      "unexpected grant: PUBLIC TRUNCATE event_inbox",
      "missing grant: continuityos_ingest INSERT event_outbox(record_id,tenant_id)",
      "continuityos_worker can change events",
      "continuityos_app can change events",
      "continuityos_ingest can delete queue rows",
      "continuityos_relay can read data",
      "continuityos_relay can INSERT",
      "continuityos_relay can change a queue row's tenant",
      "unexpected grant: continuityos_app SELECT correlation_summaries WITH GRANT OPTION",
      "owner_rights: view does not use security_invoker",
      "snapshot: materialized views bypass row-level security",
      "event_inbox: policy relay_reads_events has the wrong command",
    ]) {
      assert.ok(problems.includes(expected), `not detected: ${expected}`);
    }
  } finally {
    await unsafe.drop();
  }
});

test("a tenant reads only its own rows, even without a filter", async () => {
  await database.asApp(tenant(a), async (client) => {
    const organizations = await client.query("SELECT id FROM organizations");
    assert.deepEqual(organizations.rows, [{ id: a.tenantId }]);
    const members = await client.query(
      `SELECT m.tenant_id, u.email FROM memberships m
       JOIN users u ON u.id = m.user_id
       JOIN organizations o ON o.id = m.tenant_id`,
    );
    assert.deepEqual(members.rows, [
      { tenant_id: a.tenantId, email: "tenant-a@example.test" },
    ]);
    const other = await client.query(
      "SELECT FROM memberships WHERE tenant_id = $1",
      [b.tenantId],
    );
    assert.equal(other.rowCount, 0);
  });
});

test("a tenant cannot change or add another tenant's rows", async () => {
  await database.asApp(tenant(a), async (client) => {
    const renamed = await client.query(
      "UPDATE organizations SET name = 'taken' WHERE id = $1",
      [b.tenantId],
    );
    assert.equal(renamed.rowCount, 0);
    const demoted = await client.query(
      "UPDATE memberships SET role = 'viewer' WHERE tenant_id = $1",
      [b.tenantId],
    );
    assert.equal(demoted.rowCount, 0);
  });
  await assert.rejects(
    database.asApp(tenant(a), (client) =>
      client.query(
        "INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')",
        [b.tenantId, a.userId],
      ),
    ),
    DENIED,
  );
  await assert.rejects(
    database.asApp(tenant(a), (client) =>
      client.query(
        `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type)
         VALUES ($1, 'user', $2, 'forged', 'organization')`,
        [b.tenantId, a.userId],
      ),
    ),
    DENIED,
  );
});

test("without context, nothing is visible and nothing can be written", async () => {
  for (const context of [{}, { "app.tenant_id": "", "app.user_id": "" }]) {
    for (const table of ["organizations", "users", "memberships"])
      assert.equal(await count(context, table), 0, table);
  }
  await assert.rejects(
    database.asApp({}, (client) =>
      client.query("INSERT INTO organizations (name, slug) VALUES ('x', 'x')"),
    ),
    DENIED,
  );
});

test("a user without a tenant sees only their own organizations", async () => {
  const context = { "app.user_id": a.userId };
  assert.equal(await count(context, "organizations"), 1);
  assert.equal(await count(context, "memberships"), 1);
  assert.equal(await count(context, "users"), 0);
  // Read-only: changing a membership requires a tenant.
  const changed = await database.asApp(context, (client) =>
    client.query("UPDATE memberships SET role = 'viewer'"),
  );
  assert.equal(changed.rowCount, 0);
});

test("a sign-in identity reaches only its own user row", async () => {
  const context = {
    "app.oidc_issuer": "https://issuer.test",
    "app.oidc_subject": "tenant-a",
  };
  assert.equal(await count(context, "users"), 1);
  assert.equal(
    await count(
      { ...context, "app.oidc_issuer": "https://other.test" },
      "users",
    ),
    0,
  );
  await assert.rejects(
    database.asApp(context, (client) =>
      client.query(
        "INSERT INTO users (oidc_issuer, oidc_subject) VALUES ('https://issuer.test', 'someone-else')",
      ),
    ),
    DENIED,
  );
});

test("identity columns, deletion and audit records are off limits", async () => {
  for (const statement of [
    "UPDATE memberships SET tenant_id = tenant_id",
    "UPDATE memberships SET user_id = user_id",
    "UPDATE users SET status = 'active'",
    "DELETE FROM organizations",
    "DELETE FROM memberships",
    "TRUNCATE memberships",
    "SELECT FROM audit_events",
    "UPDATE audit_events SET action = 'x'",
    "DELETE FROM audit_events",
    "SELECT FROM schema_migrations",
    "ALTER TABLE memberships DISABLE ROW LEVEL SECURITY",
    "DROP POLICY tenant_isolation ON memberships",
    "SET ROLE continuityos_migrator",
    "CREATE TABLE continuityos.mine (id int)",
    "CREATE TABLE public.mine (id int)",
    "CREATE TEMPORARY TABLE mine (id int)",
  ]) {
    await assert.rejects(
      database.asApp(tenant(a), (client) => client.query(statement)),
      DENIED,
      statement,
    );
  }
  await database.asApp(tenant(a), (client) =>
    client.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type)
       VALUES ($1, 'user', $2, 'organization.updated', 'organization')`,
      [a.tenantId, a.userId],
    ),
  );
});

test("the table owner is also restricted", async () => {
  const visible = (context: Record<string, string>) =>
    inTransaction(database.migratorUrl, context, async (client) => {
      const { rows } = await client.query("SELECT id FROM organizations");
      return rows.map((row) => row.id);
    });
  assert.deepEqual(await visible({}), []);
  assert.deepEqual(await visible(tenant(b)), [b.tenantId]);
});

test("the keycloak and application roles cannot enter each other's database", async () => {
  const [access] = await query(
    database.adminUrl,
    `SELECT
      has_database_privilege('keycloak', current_database(), 'CONNECT') AS keycloak_here,
      has_database_privilege('continuityos_app', 'keycloak', 'CONNECT') AS app_there,
      has_database_privilege('continuityos_migrator', 'keycloak', 'CONNECT') AS migrator_there`,
  );
  assert.deepEqual(access, {
    keycloak_here: false,
    app_there: false,
    migrator_there: false,
  });
});

test("withTenant and withUser scope each transaction on a reused connection", async (t) => {
  const tenants = database.open({ DB_POOL_MAX: "1" });
  t.after(() => tenants.close());
  const ids = (scope: Tenant) =>
    tenants.withTenant(scope, (tx) =>
      tx.selectFrom("organizations").select("id").execute(),
    );
  assert.deepEqual(await ids(a), [{ id: a.tenantId }]);
  assert.deepEqual(await ids(b), [{ id: b.tenantId }]);
  const own = await tenants.withUser({ userId: a.userId }, (tx) =>
    tx.selectFrom("memberships").select("tenant_id").execute(),
  );
  assert.deepEqual(own, [{ tenant_id: a.tenantId }]);

  // A failed transaction must not leave its context behind either.
  await assert.rejects(
    tenants.withTenant(a, async () => {
      throw new Error("handler failed");
    }),
    /handler failed/,
  );
  const stranger = "0193d5f0-1111-7abc-8def-0123456789ab";
  assert.deepEqual(
    await tenants.withUser({ userId: stranger }, (tx) =>
      tx.selectFrom("organizations").selectAll().execute(),
    ),
    [],
  );
});

test("context ends with its transaction", async (t) => {
  const tenants = database.open();
  t.after(() => tenants.close());
  const remaining = await tenants.withTenant(a, async (tx) => {
    // Ends the transaction early, to look at the connection as its next user would.
    await sql`COMMIT`.execute(tx);
    const { rows } = await sql<{ tenant: string; user: string }>`SELECT
      current_setting('app.tenant_id', true) AS tenant,
      current_setting('app.user_id', true) AS "user"`.execute(tx);
    return rows[0];
  });
  assert.deepEqual(remaining, { tenant: "", user: "" });
});

test("concurrent transactions do not share context", async (t) => {
  const tenants = database.open({ DB_POOL_MAX: "4" });
  t.after(() => tenants.close());
  const results = await Promise.all(
    Array.from({ length: 40 }, async (_, index) => {
      const scope = index % 2 === 0 ? a : b;
      const rows = await tenants.withTenant(scope, (tx) =>
        tx.selectFrom("memberships").select("tenant_id").execute(),
      );
      return rows.length === 1 && rows[0]?.tenant_id === scope.tenantId;
    }),
  );
  assert.ok(results.every(Boolean));
});

test("a missing or malformed tenant ID is refused before any query", async (t) => {
  const tenants = database.open();
  t.after(() => tenants.close());
  for (const tenantId of ["", "null", `${a.tenantId}' OR true`]) {
    await assert.rejects(
      tenants.withTenant({ tenantId, userId: a.userId }, async () => {
        assert.fail("must not run");
      }),
      TypeError,
    );
  }
});

test("a slow query and a held lock end as a retryable error", async (t) => {
  const tenants = database.open({ DB_STATEMENT_TIMEOUT_MS: "200" });
  t.after(() => tenants.close());
  const timedOut = (error: unknown) =>
    error instanceof AppError && error.code === "PROCESSING_TIMEOUT";
  await database.asApp(tenant(a), async (client) => {
    await client.query("SELECT FROM organizations FOR NO KEY UPDATE");
    await assert.rejects(
      tenants.withTenant(a, (tx) =>
        tx.selectFrom("organizations").select("id").forNoKeyUpdate().execute(),
      ),
      timedOut,
    );
  });
});
