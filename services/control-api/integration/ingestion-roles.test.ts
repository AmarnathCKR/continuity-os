// The ingestion roles, each logged in with its own password (ADR-0008, section 5). The catalog test
// checks their grants and policies; these tests check what those allow and refuse in practice.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { RESTRICTED_ROLE_QUERY } from "../src/database.ts";
import {
  createTestDatabase,
  type IngestionRole,
  inTransaction,
  query,
  seedTenant,
  type Tenant,
  type TestDatabase,
} from "./harness.ts";

let database: TestDatabase;
let a: Scope;
let b: Scope;

interface Scope extends Tenant {
  projectId: string;
  systemId: string;
  environmentId: string;
  serviceId: string;
  credentialId: string;
  tokenHash: string;
}

const DENIED = { code: "42501" };
const FOREIGN_KEY = { code: "23503" };
const UNIQUE = { code: "23505" };
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const admin = <T extends object>(text: string, values?: unknown[]) =>
  query<T>(database.adminUrl, text, values);

/** An organization with a project, system, environment, linked service and credential. */
async function seedScope(name: string): Promise<Scope> {
  const tenant = await seedTenant(database, name);
  const [row] = await admin<Omit<Scope, keyof Tenant | "tokenHash">>(
    `WITH p AS (
       INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'Shop', 'shop') RETURNING id
     ), s AS (
       INSERT INTO systems (tenant_id, project_id, name, slug)
       SELECT $1, p.id, 'System', 'system' FROM p RETURNING id, project_id
     ), e AS (
       INSERT INTO environments (tenant_id, system_id, name, kind)
       SELECT $1, s.id, 'sandbox', 'sandbox' FROM s RETURNING id, system_id
     ), v AS (
       INSERT INTO services (tenant_id, system_id, name)
       SELECT $1, s.id, 'orders' FROM s RETURNING id, system_id
     )
     SELECT s.project_id AS "projectId", s.id AS "systemId", e.id AS "environmentId",
       v.id AS "serviceId"
     FROM s, e, v`,
    [tenant.tenantId],
  );
  assert.ok(row);
  await admin(
    `INSERT INTO service_environments (tenant_id, system_id, service_id, environment_id)
     VALUES ($1, $2, $3, $4)`,
    [tenant.tenantId, row.systemId, row.serviceId, row.environmentId],
  );
  const tokenHash = sha256(
    `cos_agent_${randomBytes(32).toString("base64url")}`,
  );
  const credentialId = await newCredential(
    tenant,
    row.environmentId,
    tokenHash,
  );
  return { ...tenant, ...row, credentialId, tokenHash };
}

async function newCredential(
  tenant: Tenant,
  environmentId: string,
  tokenHash = sha256(randomBytes(16).toString("hex")),
): Promise<string> {
  const [credential] = await admin<{ id: string }>(
    `INSERT INTO agent_credentials
       (tenant_id, environment_id, name, token_hash, expires_at, created_by)
     VALUES ($1, $2, 'Producer', $3, now() + interval '1 day', $4) RETURNING id`,
    [tenant.tenantId, environmentId, tokenHash, tenant.userId],
  );
  return credential?.id ?? "";
}

let sequence = 0;
/** The columns the gateway inserts, for an event in `scope`; `overrides` replace any of them. */
function eventRow(scope: Scope, overrides: Record<string, unknown> = {}) {
  return {
    tenant_id: scope.tenantId,
    project_id: scope.projectId,
    system_id: scope.systemId,
    environment_id: scope.environmentId,
    service_id: null as string | null,
    credential_id: scope.credentialId,
    event_id: `e-${++sequence}`,
    source: "/orders",
    type: "com.example.order.created",
    event_time: "2026-12-21T11:59:30Z",
    received_at: "2026-12-21T12:00:00Z",
    clock_skew: false,
    correlation_id: "c-1",
    traceparent: `00-${"a".repeat(32)}-${"b".repeat(16)}-01`,
    content_hash: sha256(String(sequence)),
    envelope: JSON.stringify({
      id: `e-${sequence}`,
      time: "2026-12-21T11:59:30Z",
    }),
    data: JSON.stringify({ orderId: "ord_1" }),
    ...overrides,
  };
}

const insertEvent = (
  client: {
    query: (
      text: string,
      values: unknown[],
    ) => Promise<{ rows: { id: string }[] }>;
  },
  row: Record<string, unknown>,
  suffix = "RETURNING id",
) => {
  const columns = Object.keys(row);
  return client.query(
    `INSERT INTO event_inbox (${columns.join(", ")})
     VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")}) ${suffix}`,
    Object.values(row),
  );
};

const asTenant = (scope: Tenant) => ({ "app.tenant_id": scope.tenantId });

/** Writes an event and its queue row as the gateway does, and returns the record ID. */
const ingest = (scope: Scope, overrides: Record<string, unknown> = {}) =>
  database.asRole("continuityos_ingest", asTenant(scope), async (client) => {
    const { rows } = await insertEvent(client, eventRow(scope, overrides));
    const id = rows[0]?.id ?? "";
    await client.query(
      "INSERT INTO event_outbox (record_id, tenant_id) VALUES ($1, $2)",
      [id, scope.tenantId],
    );
    return id;
  });

before(async () => {
  database = await createTestDatabase();
  a = await seedScope("tenant-a");
  b = await seedScope("tenant-b");
});
after(() => database?.drop());

test("the ingest role finds a credential only by its token's hash, and none once a tenant is set", async () => {
  const find = (context: Record<string, string>) =>
    database.asRole("continuityos_ingest", context, async (client) => {
      const { rows } = await client.query(
        "SELECT id, tenant_id, environment_id, expires_at, revoked_at FROM agent_credentials",
      );
      return rows.map((row) => row.id);
    });
  assert.deepEqual(await find({ "app.agent_token_hash": a.tokenHash }), [
    a.credentialId,
  ]);
  assert.deepEqual(await find({}), []);
  assert.deepEqual(
    await find({ "app.agent_token_hash": sha256("unknown") }),
    [],
  );
  assert.deepEqual(await find(asTenant(a)), []);
  assert.deepEqual(
    await find({ "app.agent_token_hash": a.tokenHash, ...asTenant(a) }),
    [],
  );
  await assert.rejects(
    database.asRole(
      "continuityos_ingest",
      { "app.agent_token_hash": a.tokenHash },
      (client) =>
        client.query("SELECT name, created_by FROM agent_credentials"),
    ),
    DENIED,
  );
});

test("the ingest role writes events and queue rows for its credential's tenant only", async () => {
  const id = await ingest(a);
  assert.ok(id);
  const visible = (scope: Tenant) =>
    database.asRole("continuityos_ingest", asTenant(scope), async (client) => {
      const { rows } = await client.query(
        "SELECT id FROM event_inbox WHERE id = $1",
        [id],
      );
      return rows.length;
    });
  assert.equal(await visible(a), 1);
  assert.equal(await visible(b), 0);

  // Into another organization, while the transaction is scoped to this one.
  await assert.rejects(ingest(a, { tenant_id: b.tenantId }), DENIED);
  await assert.rejects(ingest(a, { id: crypto.randomUUID() }), DENIED);
  // Without a tenant, nothing can be written.
  await assert.rejects(
    database.asRole("continuityos_ingest", {}, (client) =>
      insertEvent(client, eventRow(a)),
    ),
    DENIED,
  );
  for (const statement of [
    "UPDATE event_inbox SET type = 'x.y' WHERE id = $1",
    "DELETE FROM event_inbox WHERE id = $1",
    "DELETE FROM event_outbox WHERE record_id = $1",
    "SELECT record_id FROM event_outbox WHERE record_id = $1",
    // Stored data and attributes it does not need for duplicates.
    "SELECT data FROM event_inbox WHERE id = $1",
    "SELECT envelope, type, correlation_id FROM event_inbox WHERE id = $1",
    // It cannot choose a record ID, or a queue row's attempts or parking.
    "INSERT INTO event_outbox (record_id, tenant_id, parked_at) SELECT $1, tenant_id, now() FROM event_inbox WHERE id = $1",
  ])
    await assert.rejects(
      database.asRole("continuityos_ingest", asTenant(a), (client) =>
        client.query(statement, [id]),
      ),
      DENIED,
      statement,
    );
});

test("a retry finds the stored event's hash instead of inserting it again", async () => {
  const row = eventRow(a);
  await ingest(a, row);
  const result = await database.asRole(
    "continuityos_ingest",
    asTenant(a),
    async (client) => {
      const retry = await insertEvent(
        client,
        { ...row, content_hash: sha256("different") },
        "ON CONFLICT ON CONSTRAINT event_inbox_identity DO NOTHING RETURNING id",
      );
      const { rows } = await client.query(
        `SELECT content_hash FROM event_inbox
         WHERE tenant_id = $1 AND environment_id = $2 AND service_id IS NOT DISTINCT FROM $3
           AND source = $4 AND event_id = $5`,
        [
          row.tenant_id,
          row.environment_id,
          row.service_id,
          row.source,
          row.event_id,
        ],
      );
      return { inserted: retry.rows.length, stored: rows[0]?.content_hash };
    },
  );
  assert.deepEqual(result, { inserted: 0, stored: row.content_hash });
});

test("identity treats no service as one value, and a service as another", async () => {
  const row = eventRow(a);
  await ingest(a, row);
  // The same identity without a service again: refused by the constraint itself.
  await assert.rejects(ingest(a, { event_id: row.event_id }), UNIQUE);
  // The same ID from a service is a different identity.
  assert.ok(
    await ingest(a, { event_id: row.event_id, service_id: a.serviceId }),
  );
});

test("the database keeps an event's scope, service and credential consistent", async () => {
  const [unlinked] = await admin<{ id: string }>(
    "INSERT INTO services (tenant_id, system_id, name) VALUES ($1, $2, 'unlinked') RETURNING id",
    [a.tenantId, a.systemId],
  );
  const [otherEnvironment] = await admin<{ id: string }>(
    `INSERT INTO environments (tenant_id, system_id, name, kind)
     VALUES ($1, $2, 'development', 'development') RETURNING id`,
    [a.tenantId, a.systemId],
  );
  const [otherProject] = await admin<{ id: string }>(
    "INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'Other', 'other') RETURNING id",
    [a.tenantId],
  );
  const otherCredential = await newCredential(a, otherEnvironment?.id ?? "");
  for (const [overrides, why] of [
    [{ service_id: unlinked?.id }, "service not linked to the environment"],
    [{ credential_id: otherCredential }, "credential of another environment"],
    [{ credential_id: b.credentialId }, "credential of another organization"],
    [{ project_id: otherProject?.id }, "system of another project"],
    [
      { environment_id: b.environmentId },
      "environment of another organization",
    ],
  ] as const)
    await assert.rejects(ingest(a, overrides), FOREIGN_KEY, why);
});

test("the gateway must supply the receipt time and skew flag it measured", async () => {
  for (const column of ["received_at", "clock_skew"]) {
    const row: Record<string, unknown> = eventRow(a);
    delete row[column];
    await assert.rejects(
      database.asRole("continuityos_ingest", asTenant(a), (client) =>
        insertEvent(client, row),
      ),
      { code: "23502" },
      column,
    );
  }
});

test("the relay reads every tenant's queue and event attributes, never data", async () => {
  const fromA = await ingest(a);
  const fromB = await ingest(b);
  const relay = <T>(run: Parameters<TestDatabase["asApp"]>[1]) =>
    database.asRole("continuityos_relay", {}, run) as Promise<T>;

  const queued = await relay<string[]>(async (client) => {
    const { rows } = await client.query(
      `SELECT q.record_id, e.type, e.event_time, e.traceparent, e.correlation_id
       FROM event_outbox q JOIN event_inbox e ON e.tenant_id = q.tenant_id AND e.id = q.record_id`,
    );
    return rows.map((row) => row.record_id);
  });
  assert.ok(queued.includes(fromA) && queued.includes(fromB));

  for (const statement of [
    "SELECT data FROM event_inbox",
    "SELECT envelope FROM event_inbox",
    "SELECT * FROM event_inbox",
    "SELECT content_hash FROM event_inbox",
    "UPDATE event_inbox SET type = 'x.y'",
    `INSERT INTO event_outbox (record_id, tenant_id) VALUES ('${fromA}', '${a.tenantId}')`,
    `UPDATE event_outbox SET tenant_id = '${b.tenantId}' WHERE record_id = '${fromA}'`,
  ])
    await assert.rejects(
      relay((client) => client.query(statement)),
      DENIED,
      statement,
    );

  // Its claim (ADR-0007, section 5): the row lock needs only its UPDATE on the queue, so the lock
  // must name the queue alone; locking the joined event too would need UPDATE on events.
  const claimed = await relay<string[]>(async (client) => {
    const { rows } = await client.query(
      `SELECT q.record_id, e.type FROM event_outbox q
       JOIN event_inbox e ON e.tenant_id = q.tenant_id AND e.id = q.record_id
       WHERE q.parked_at IS NULL
       ORDER BY q.publish_attempts, q.record_id LIMIT 100
       FOR UPDATE OF q SKIP LOCKED`,
    );
    return rows.map((row) => row.record_id);
  });
  assert.ok(claimed.includes(fromA) && claimed.includes(fromB));
  await assert.rejects(
    relay((client) =>
      client.query(
        `SELECT q.record_id FROM event_outbox q
         JOIN event_inbox e ON e.tenant_id = q.tenant_id AND e.id = q.record_id
         FOR UPDATE SKIP LOCKED`,
      ),
    ),
    DENIED,
  );

  // What it does: count a failure, park, and delete once published.
  const changed = await relay<number[]>(async (client) => {
    const parked = await client.query(
      "UPDATE event_outbox SET publish_attempts = publish_attempts + 1, parked_at = now() WHERE record_id = $1",
      [fromA],
    );
    const deleted = await client.query(
      "DELETE FROM event_outbox WHERE record_id = $1",
      [fromB],
    );
    return [parked.rowCount ?? 0, deleted.rowCount ?? 0];
  });
  assert.deepEqual(changed, [1, 1]);

  const timeout = await relay<string>(async (client) => {
    const { rows } = await client.query("SHOW transaction_timeout");
    return rows[0]?.transaction_timeout;
  });
  assert.equal(timeout, "15s");
});

test("the worker records each message once, only within the message's tenant", async () => {
  const fromA = await ingest(a);
  const fromB = await ingest(b);
  const worker = (scope: Tenant, run: Parameters<TestDatabase["asApp"]>[1]) =>
    database.asRole("continuityos_worker", asTenant(scope), run);
  const record = (tenant: string, id: string) =>
    worker(a, (client) =>
      client.query(
        "INSERT INTO processed_events (consumer, tenant_id, record_id) VALUES ('correlation-projector', $1, $2)",
        [tenant, id],
      ),
    );

  await record(a.tenantId, fromA);
  await assert.rejects(record(a.tenantId, fromA), UNIQUE);
  // A message naming another tenant, or another tenant's record, is refused.
  await assert.rejects(record(b.tenantId, fromB), DENIED);
  await assert.rejects(record(a.tenantId, fromB), FOREIGN_KEY);
  const seen = await worker(a, async (client) => {
    const { rows } = await client.query(
      "SELECT id FROM event_inbox WHERE id = $1",
      [fromB],
    );
    return rows.length;
  });
  assert.equal(seen, 0);

  // The projection, from the stored event.
  await worker(a, (client) =>
    client.query(
      `INSERT INTO correlation_summaries (tenant_id, environment_id, correlation_id,
         first_event_time, last_event_time, event_count, latest_record_id, latest_type)
       SELECT tenant_id, environment_id, correlation_id, event_time, event_time, 1, id, type
       FROM event_inbox WHERE id = $1
       ON CONFLICT (tenant_id, environment_id, correlation_id) DO UPDATE
         SET event_count = correlation_summaries.event_count + 1, updated_at = now()`,
      [fromA],
    ),
  );
  // The summary's latest event must be one of its own: same environment and correlation.
  const elsewhere = await ingest(a, { correlation_id: "c-other" });
  await assert.rejects(
    worker(a, (client) =>
      client.query(
        `UPDATE correlation_summaries SET latest_record_id = $1
         WHERE tenant_id = current_setting('app.tenant_id')::uuid`,
        [elsewhere],
      ),
    ),
    FOREIGN_KEY,
  );
  for (const statement of [
    "SELECT data FROM event_inbox",
    "SELECT envelope FROM event_inbox",
    "DELETE FROM processed_events",
    "UPDATE event_inbox SET type = 'x.y'",
    "DELETE FROM correlation_summaries",
    "INSERT INTO event_outbox (record_id, tenant_id) VALUES (gen_random_uuid(), current_setting('app.tenant_id')::uuid)",
  ])
    await assert.rejects(
      worker(a, (client) => client.query(statement)),
      DENIED,
      statement,
    );
});

// The evaluator uses it too, for its own rows only: contracts-roles.test.ts checks that.
test("only the consumer roles can use consumer_attempts", async () => {
  const upsert = `INSERT INTO consumer_attempts (consumer, consumer_group, topic, kafka_partition,
      committed_offset, attempts)
    VALUES ('correlation-projector', 'continuityos-correlation-projector', 'continuity.events.v1', 0,
      42, 1)
    ON CONFLICT (consumer, consumer_group, topic, kafka_partition) DO UPDATE
      SET attempts = consumer_attempts.attempts + 1, updated_at = now()`;
  await database.asRole("continuityos_worker", {}, (client) =>
    client.query(upsert),
  );
  await database.asRole("continuityos_worker", {}, (client) =>
    client.query(upsert),
  );
  const [row] = await admin<{ attempts: number }>(
    "SELECT attempts FROM consumer_attempts",
  );
  assert.equal(row?.attempts, 2);
  for (const role of ["continuityos_worker", "continuityos_evaluator"] as const)
    await assert.rejects(
      database.asRole(role, {}, (client) =>
        client.query("DELETE FROM consumer_attempts"),
      ),
      DENIED,
      role,
    );
  for (const role of ["continuityos_ingest", "continuityos_relay"] as const)
    await assert.rejects(
      database.asRole(role, {}, (client) =>
        client.query("SELECT * FROM consumer_attempts"),
      ),
      DENIED,
      role,
    );
  await assert.rejects(
    database.asApp({}, (client) =>
      client.query("SELECT * FROM consumer_attempts"),
    ),
    DENIED,
  );
});

test("the control API reads events and summaries, and changes none", async () => {
  await ingest(a);
  const count = await database.asApp(asTenant(a), async (client) => {
    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM event_inbox",
    );
    await client.query("SELECT * FROM correlation_summaries");
    return rows[0]?.n;
  });
  assert.ok(count > 0);
  for (const statement of [
    "UPDATE event_inbox SET type = 'x.y'",
    "SELECT * FROM event_outbox",
    "SELECT * FROM processed_events",
    "INSERT INTO correlation_summaries (tenant_id) VALUES (current_setting('app.tenant_id')::uuid)",
  ])
    await assert.rejects(
      database.asApp(asTenant(a), (client) => client.query(statement)),
      DENIED,
      statement,
    );
});

test("the ingest role's statement logs omit bound parameters", async () => {
  const settings = await database.asRole(
    "continuityos_ingest",
    {},
    async (client) => {
      const { rows } = await client.query(
        `SELECT current_setting('log_parameter_max_length') AS normal,
         current_setting('log_parameter_max_length_on_error') AS on_error`,
      );
      return rows[0];
    },
  );
  assert.deepEqual(settings, { normal: "0", on_error: "0" });
  // Only a superuser can change the first. PostgreSQL lets any session change the second, so the
  // gateway must leave it alone and check both at startup (task 05).
  await assert.rejects(
    database.asRole("continuityos_ingest", {}, (client) =>
      client.query("SET log_parameter_max_length = -1"),
    ),
    DENIED,
  );
});

test("each runtime role passes the shared role check, logged in as itself", async () => {
  const roles: IngestionRole[] = [
    "continuityos_ingest",
    "continuityos_relay",
    "continuityos_worker",
  ];
  for (const role of roles) {
    const problems = await database.asRole(role, {}, async (client) => {
      const { rows } = await client.query(
        "SELECT current_user AS role, continuityos.role_problems() AS problems",
      );
      return rows[0];
    });
    assert.deepEqual(problems, { role, problems: [] });
  }
  const app = await database.asApp({}, async (client) => {
    const { rows } = await client.query(
      "SELECT continuityos.role_problems() AS p",
    );
    return rows[0]?.p;
  });
  assert.deepEqual(app, []);
});

test("the shared role check names every forbidden property", async () => {
  const suffix = randomBytes(4).toString("hex");
  const roles: Record<string, [string, string[]]> = {
    [`test_bypass_${suffix}`]: ["BYPASSRLS", ["can bypass row-level security"]],
    [`test_creator_${suffix}`]: [
      "CREATEDB CREATEROLE REPLICATION",
      ["can create databases", "can create roles", "can replicate"],
    ],
    // NOINHERIT still allows SET ROLE, so membership alone counts.
    [`test_member_${suffix}`]: [
      "NOINHERIT IN ROLE continuityos_migrator",
      [
        "can create objects in the schema",
        "can use role continuityos_migrator",
        "is the migration role",
        "owns ContinuityOS objects",
      ],
    ],
    // Neither role is privileged, but another role's grants come with it.
    [`test_app_${suffix}`]: [
      "IN ROLE continuityos_app",
      ["can use role continuityos_app"],
    ],
    [`test_reader_${suffix}`]: [
      "IN ROLE pg_read_all_data",
      ["can use role pg_read_all_data"],
    ],
    [`test_owner_${suffix}`]: ["", ["owns ContinuityOS objects"]],
    // Could plant a function that shadows a built-in one, or a schema.
    [`test_schema_${suffix}`]: ["", ["can create objects in the schema"]],
    [`test_database_${suffix}`]: ["", ["can create schemas in the database"]],
    // Could turn off foreign keys and triggers, or put token hashes back into the logs.
    [`test_setting_${suffix}`]: ["", ["can change protected settings"]],
    [`test_clean_${suffix}`]: ["", []],
  };
  const password = randomBytes(12).toString("hex");
  const loginUrl = (name: string) => {
    const url = new URL(database.appUrl);
    url.username = name;
    url.password = password;
    return url.href;
  };
  try {
    for (const [name, [options]] of Object.entries(roles))
      await admin(
        `CREATE ROLE ${name} LOGIN PASSWORD '${password}' ${options};
         GRANT CONNECT ON DATABASE ${new URL(database.adminUrl).pathname.slice(1)} TO ${name};
         GRANT USAGE ON SCHEMA continuityos TO ${name}`,
      );
    // A function is enough; the check also covers the schema, tables and types.
    await admin(
      `CREATE FUNCTION continuityos.owned_elsewhere() RETURNS int LANGUAGE sql RETURN 1;
       ALTER FUNCTION continuityos.owned_elsewhere() OWNER TO test_owner_${suffix};
       GRANT CREATE ON SCHEMA continuityos TO test_schema_${suffix};
       GRANT CREATE ON DATABASE ${new URL(database.adminUrl).pathname.slice(1)} TO test_database_${suffix};
       GRANT SET ON PARAMETER session_replication_role TO test_setting_${suffix}`,
    );
    for (const [name, [, expected]] of Object.entries(roles)) {
      const found = await inTransaction(loginUrl(name), {}, async (client) => {
        const { rows } = await client.query(
          "SELECT continuityos.role_problems() AS problems",
        );
        // The control API's own startup query must reach the same verdict.
        const api = await client.query(RESTRICTED_ROLE_QUERY);
        return {
          problems: rows[0]?.problems,
          restricted: api.rows[0]?.restricted,
        };
      });
      assert.deepEqual(found.problems, expected.sort(), name);
      assert.equal(
        found.restricted,
        expected.length === 0,
        `${name}: API check`,
      );
    }
    // Logging in as the superuser and switching to a runtime role is refused too.
    const switched = await inTransaction(
      database.adminUrl,
      {},
      async (client) => {
        await client.query("SET LOCAL ROLE continuityos_ingest");
        const { rows } = await client.query(
          "SELECT continuityos.role_problems() AS problems",
        );
        return rows[0]?.problems as string[];
      },
    );
    assert.ok(switched.includes("superuser"));
    assert.ok(switched.some((problem) => problem.startsWith("can use role")));
  } finally {
    for (const name of Object.keys(roles))
      await admin(`DROP OWNED BY ${name}; DROP ROLE IF EXISTS ${name}`);
  }
});
