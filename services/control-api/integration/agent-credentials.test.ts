import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTestApi, type TestApi, type User } from "./api.ts";

let api: TestApi;
let alice: User;
let counter = 0;
before(async () => {
  api = await createTestApi();
  alice = await api.createUser("alice");
});
after(() => api?.close());

const MISSING = "0193d5f0-1111-7abc-8def-0123456789ab";
const LIMIT = 20;
const TOKEN = /^cos_agent_[A-Za-z0-9_-]{43}$/;
const credentials = (org: string) => `/organizations/${org}/agent-credentials`;
const unique = (prefix: string) => `${prefix}-${++counter}`;
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** An organization with a project, a system, an environment and a service linked to it. */
async function setUp(owner: User = alice) {
  const org = await api.createOrganization(owner);
  const post = async (path: string, body: object) => {
    const response = await api.send(owner, "POST", path, body);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.id as string;
  };
  const projectId = await post(`/organizations/${org}/projects`, {
    name: "Shop",
    slug: "shop",
  });
  const systemId = await post(`/organizations/${org}/systems`, {
    projectId,
    name: "System",
    slug: unique("system"),
  });
  const environmentId = await post(`/organizations/${org}/environments`, {
    systemId,
    name: unique("env"),
    kind: "sandbox",
  });
  const serviceId = await post(`/organizations/${org}/services`, {
    systemId,
    name: unique("service"),
    environmentIds: [environmentId],
  });
  return { org, projectId, systemId, environmentId, serviceId };
}

const create = (
  org: string,
  body: object,
  headers: Record<string, string> = {},
  caller: User = alice,
) =>
  api.send(
    caller,
    "POST",
    credentials(org),
    { name: "Producer", ...body },
    headers,
  );

const revoke = (org: string, id: string) =>
  api.send(alice, "POST", `${credentials(org)}/${id}/revoke`);

const activeCount = async (org: string, environmentId: string) => {
  const [row] = await api.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM agent_credentials
     WHERE tenant_id = $1 AND environment_id = $2 AND revoked_at IS NULL AND expires_at > now()`,
    [org, environmentId],
  );
  return row?.n;
};

const audit = (org: string, resourceId: string) =>
  api.sql<{ action: string; actor_id: string; metadata: unknown }>(
    `SELECT action, actor_id, metadata FROM audit_events
     WHERE tenant_id = $1 AND resource_id = $2 ORDER BY id`,
    [org, resourceId],
  );

/** Inserts credentials directly, as the superuser: `active`, `revoked` or `expired`. */
const seed = (
  org: string,
  environmentId: string,
  n: number,
  state: "active" | "revoked" | "expired" = "active",
) =>
  api.sql(
    `INSERT INTO agent_credentials (tenant_id, environment_id, name, token_hash, created_by,
       created_at, expires_at, revoked_at, revoked_by)
     SELECT $1, $2, 'seeded-' || i, encode(sha256(gen_random_uuid()::text::bytea), 'hex'), $3,
       CASE WHEN $4 = 'expired' THEN now() - interval '2 days' ELSE now() END,
       CASE WHEN $4 = 'expired' THEN now() - interval '1 day' ELSE now() + interval '1 day' END,
       CASE WHEN $4 = 'revoked' THEN now() END,
       CASE WHEN $4 = 'revoked' THEN $3::uuid END
     FROM generate_series(1, $5::int) AS i`,
    [org, environmentId, alice.id, state, n],
  );

/** Runs the statements as the runtime role, in a transaction that stays open until `finish`. */
async function hold(org: string, statements: [string, unknown[]][]) {
  let finish = () => {};
  let started = () => {};
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const done = api.database.asApp({ "app.tenant_id": org }, async (client) => {
    for (const [statement, values] of statements)
      await client.query(statement, values);
    await new Promise<void>((resolve) => {
      finish = resolve;
      started();
    });
  });
  await Promise.race([running, done]);
  return {
    async finish() {
      finish();
      await done;
    },
  };
}

/** What ingestion holds while it writes a batch (ADR-0008, section 2). */
const SHARED_LOCK =
  "SELECT pg_advisory_xact_lock_shared(2, continuityos.agent_credential_lock_key($1))";

test("a credential is created with a one-time token, stored only as its hash, and audited", async () => {
  const { org, environmentId } = await setUp();
  const response = await api.app.inject({
    method: "POST",
    url: `/api/v1${credentials(org)}`,
    headers: { authorization: "Bearer alice", "idempotency-key": randomUUID() },
    payload: { name: "Producer", environmentId },
  });
  const status = response.statusCode;
  const body = response.json();
  const replayed = response.headers["idempotent-replayed"] === "true";
  assert.equal(status, 201);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(replayed, false);
  assert.match(body.token, TOKEN);
  const { credential } = body;
  assert.deepEqual(Object.keys(credential).sort(), [
    "createdAt",
    "createdBy",
    "environmentId",
    "expiresAt",
    "id",
    "name",
    "revokedAt",
    "revokedBy",
    "scopes",
    "serviceId",
    "status",
  ]);
  assert.equal(credential.name, "Producer");
  assert.equal(credential.environmentId, environmentId);
  assert.equal(credential.serviceId, null);
  assert.deepEqual(credential.scopes, ["events:write"]);
  assert.equal(credential.status, "active");
  assert.equal(credential.createdBy, alice.id);
  assert.equal(credential.revokedAt, null);
  // AGENT_CREDENTIAL_TTL_DAYS is 90 in the test settings.
  assert.equal(
    Date.parse(credential.expiresAt) - Date.parse(credential.createdAt),
    90 * 24 * 60 * 60 * 1000,
  );

  const [stored] = await api.sql<{ token_hash: string }>(
    "SELECT token_hash FROM agent_credentials WHERE id = $1",
    [credential.id],
  );
  assert.equal(stored?.token_hash, sha256(body.token));
  assert.deepEqual(await audit(org, credential.id), [
    {
      action: "agent_credential.created",
      actor_id: alice.id,
      metadata: { references: { environmentId, serviceId: null } },
    },
  ]);
});

test("a retried creation returns the credential without its token", async () => {
  const { org, environmentId } = await setUp();
  const key = { "idempotency-key": randomUUID() };
  const first = await create(org, { environmentId }, key);
  const again = await create(org, { environmentId }, key);
  assert.equal(first.status, 201);
  assert.deepEqual([again.status, again.replayed], [201, true]);
  assert.deepEqual(again.body, { credential: first.body.credential });
  assert.equal(await activeCount(org, environmentId), 1);

  const changed = await create(org, { environmentId, name: "Other" }, key);
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, "IDEMPOTENCY_KEY_REUSED");
});

test("neither the token nor its hash appears anywhere but the hash column", async () => {
  const { org, environmentId, serviceId } = await setUp();
  const key = { "idempotency-key": randomUUID() };
  const created = await create(org, { environmentId, serviceId }, key);
  assert.equal(created.status, 201);
  const { token } = created.body;
  const hash = sha256(token);
  const id = created.body.credential.id;

  const responses = [
    (await create(org, { environmentId, serviceId }, key)).body,
    (await api.send(alice, "GET", credentials(org))).body,
    (await revoke(org, id)).body,
    (await revoke(org, id)).body,
  ];
  assert.ok(JSON.stringify(created.body).includes(token));
  assert.ok(!JSON.stringify(created.body).includes(hash));
  for (const response of responses) {
    const text = JSON.stringify(response);
    assert.ok(!text.includes(token) && !text.includes(hash), text);
  }

  // Every row of every table, with only the hash column left out.
  const tables = await api.sql<{ name: string }>(
    `SELECT relname AS name FROM pg_class
     WHERE relnamespace = 'continuityos'::regnamespace AND relkind = 'r'`,
  );
  assert.ok(tables.some(({ name }) => name === "idempotency_keys"));
  for (const { name } of tables) {
    const [row] = await api.sql<{ data: string | null }>(
      `SELECT string_agg((to_jsonb(t) - 'token_hash')::text, ' ') AS data FROM continuityos.${name} t`,
    );
    const data = row?.data ?? "";
    assert.ok(!data.includes(token), `token in ${name}`);
    assert.ok(!data.includes(hash), `hash in ${name}`);
  }

  const logs = api.rawLogs();
  assert.ok(logs.length > 0);
  assert.ok(!logs.includes(token) && !logs.includes(hash));
  const spans = JSON.stringify(
    api.spans().map((span) => [span.name, span.attributes, span.events]),
  );
  assert.ok(!spans.includes(token) && !spans.includes(hash));
});

test("a credential can be limited to a service linked to its environment", async () => {
  const { org, systemId, environmentId, serviceId } = await setUp();
  const linked = await create(org, { environmentId, serviceId });
  assert.equal(linked.status, 201);
  assert.equal(linked.body.credential.serviceId, serviceId);
  assert.deepEqual((await audit(org, linked.body.credential.id))[0]?.metadata, {
    references: { environmentId, serviceId },
  });

  // In the same system, but not linked to the environment.
  const unlinked = await api.send(
    alice,
    "POST",
    `/organizations/${org}/services`,
    {
      systemId,
      name: unique("service"),
    },
  );
  const other = await setUp();
  for (const body of [
    { environmentId, serviceId: unlinked.body.id },
    { environmentId, serviceId: other.serviceId },
    { environmentId: other.environmentId },
    { environmentId: other.environmentId, serviceId: other.serviceId },
    { environmentId: MISSING },
  ]) {
    const { status, body: response } = await create(org, body);
    assert.equal(status, 404, JSON.stringify(body));
    assert.equal(response.error.code, "NOT_FOUND");
  }
  assert.equal(await activeCount(org, environmentId), 1);
  assert.equal(await activeCount(other.org, other.environmentId), 0);
});

test("the database refuses a service that is not linked to the environment", async () => {
  const { org, systemId, environmentId } = await setUp();
  const [service] = await api.sql<{ id: string }>(
    "INSERT INTO services (tenant_id, system_id, name) VALUES ($1, $2, 'unlinked') RETURNING id",
    [org, systemId],
  );
  await assert.rejects(
    api.sql(
      `INSERT INTO agent_credentials
         (tenant_id, environment_id, service_id, name, token_hash, expires_at, created_by)
       VALUES ($1, $2, $3, 'x', repeat('a', 64), now() + interval '1 day', $4)`,
      [org, environmentId, service?.id, alice.id],
    ),
    /foreign key/,
  );
});

test("an archived project or system accepts no new credentials", async () => {
  const { org, projectId, systemId, environmentId } = await setUp();
  for (const [path, code] of [
    [`/organizations/${org}/projects/${projectId}`, "PROJECT_ARCHIVED"],
    [`/organizations/${org}/systems/${systemId}`, "SYSTEM_ARCHIVED"],
  ] as const) {
    await api.send(alice, "PATCH", path, { status: "archived" });
    const refused = await create(org, { environmentId });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, code);
    await api.send(alice, "PATCH", path, { status: "active" });
  }
  assert.equal((await create(org, { environmentId })).status, 201);
});

test("race: a creation while its project or system is being archived waits, then is refused", async () => {
  for (const [table, code] of [
    ["projects", "PROJECT_ARCHIVED"],
    ["systems", "SYSTEM_ARCHIVED"],
  ] as const) {
    const setup = await setUp();
    const id = table === "projects" ? setup.projectId : setup.systemId;
    const archive = await hold(setup.org, [
      [`UPDATE ${table} SET status = 'archived' WHERE id = $1`, [id]],
    ]);
    const attempt = create(setup.org, { environmentId: setup.environmentId });
    assert.equal(
      await Promise.race([attempt, delay(200, "waiting")]),
      "waiting",
    );
    await archive.finish();
    const result = await attempt;
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, code);
  }
});

test("an environment has at most 20 active credentials; revoked, expired and other environments' do not count", async () => {
  const { org, systemId, environmentId } = await setUp();
  await seed(org, environmentId, LIMIT - 1);
  await seed(org, environmentId, 3, "revoked");
  await seed(org, environmentId, 3, "expired");
  assert.equal((await create(org, { environmentId })).status, 201);
  const refused = await create(org, { environmentId });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "CREDENTIAL_LIMIT_REACHED");
  assert.equal(await activeCount(org, environmentId), LIMIT);

  const second = await api.send(
    alice,
    "POST",
    `/organizations/${org}/environments`,
    {
      systemId,
      name: unique("env"),
      kind: "sandbox",
    },
  );
  assert.equal(
    (await create(org, { environmentId: second.body.id })).status,
    201,
  );
});

test("race: parallel creates at 19 active credentials give exactly 20", async () => {
  const { org, environmentId } = await setUp();
  await seed(org, environmentId, LIMIT - 1);
  const results = await Promise.all(
    Array.from({ length: 10 }, () => create(org, { environmentId })),
  );
  const statuses = results.map((result) => result.status).sort();
  assert.deepEqual(statuses, [201, ...Array(9).fill(409)]);
  assert.equal(await activeCount(org, environmentId), LIMIT);
});

test("race: a creation that waits for a concurrent one sees it in the count", async () => {
  const { org, environmentId } = await setUp();
  await seed(org, environmentId, LIMIT - 1);
  // A concurrent creation of the 20th credential, holding the organization lock.
  const concurrent = await hold(org, [
    ["SELECT FROM organizations FOR NO KEY UPDATE", []],
    [
      `INSERT INTO agent_credentials (tenant_id, environment_id, name, token_hash, expires_at, created_by)
       VALUES ($1, $2, 'concurrent', repeat('b', 64), now() + interval '1 day', $3)`,
      [org, environmentId, alice.id],
    ],
  ]);
  const attempt = create(org, { environmentId });
  assert.equal(await Promise.race([attempt, delay(200, "waiting")]), "waiting");
  await concurrent.finish();
  const result = await attempt;
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, "CREDENTIAL_LIMIT_REACHED");
  assert.equal(await activeCount(org, environmentId), LIMIT);
});

test("revoking is audited and permanent, and repeating it changes nothing", async () => {
  const { org, environmentId, serviceId } = await setUp();
  const created = await create(org, { environmentId, serviceId });
  const id = created.body.credential.id;

  const first = await revoke(org, id);
  assert.equal(first.status, 200);
  assert.equal(first.body.status, "revoked");
  assert.equal(first.body.revokedBy, alice.id);
  assert.ok(Date.parse(first.body.revokedAt) > 0);

  const again = await revoke(org, id);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, first.body);
  assert.deepEqual(
    (await audit(org, id)).map(({ action, metadata }) => [action, metadata]),
    [
      [
        "agent_credential.created",
        { references: { environmentId, serviceId } },
      ],
      [
        "agent_credential.revoked",
        {
          changedFields: ["revokedAt", "revokedBy"],
          references: { environmentId, serviceId },
        },
      ],
    ],
  );
  const listed = await api.send(alice, "GET", credentials(org));
  assert.equal(listed.body.items[0].status, "revoked");
  assert.equal(await activeCount(org, environmentId), 0);
  // Even the runtime role cannot undo a revocation, or change anything but the revocation.
  const asApp = (statement: string) =>
    api.database.asApp({ "app.tenant_id": org }, (client) =>
      client.query(statement, [id]),
    );
  await assert.rejects(
    asApp(
      "UPDATE agent_credentials SET revoked_at = NULL, revoked_by = NULL WHERE id = $1",
    ),
    /revocation is final/,
  );
  await assert.rejects(
    asApp(
      "UPDATE agent_credentials SET expires_at = now() + interval '1 year' WHERE id = $1",
    ),
    /permission denied/,
  );
});

test("an expired credential is shown as expired and can be revoked", async () => {
  const { org, environmentId } = await setUp();
  const id = (await create(org, { environmentId })).body.credential.id;
  await api.sql(
    `UPDATE agent_credentials
     SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'
     WHERE id = $1`,
    [id],
  );
  const listed = await api.send(alice, "GET", credentials(org));
  assert.equal(listed.body.items[0].status, "expired");
  const revoked = await revoke(org, id);
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.status, "revoked");
});

test("the database's clock alone decides whether a credential has expired", async (t) => {
  const { org, environmentId } = await setUp();
  const over = (await create(org, { environmentId })).body.credential.id;
  const valid = (await create(org, { environmentId })).body.credential.id;
  await api.sql(
    `UPDATE agent_credentials
     SET created_at = now() - interval '1 day',
       expires_at = CASE WHEN id = $1 THEN now() ELSE now() + interval '5 minutes' END
     WHERE id IN ($1, $2)`,
    [over, valid],
  );
  for (const difference of [-600_000, 600_000]) {
    // Only this process's clock changes, as when it and the database's drift apart.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + difference });
    try {
      const { body } = await api.send(alice, "GET", credentials(org));
      assert.deepEqual(
        body.items.map((item: { id: string; status: string }) => [
          item.id,
          item.status,
        ]),
        [
          [valid, "active"],
          [over, "expired"],
        ],
      );
    } finally {
      t.mock.timers.reset();
    }
  }
});

test("revoking an unknown credential is not found", async () => {
  const { org } = await setUp();
  const { status, body } = await revoke(org, MISSING);
  assert.equal(status, 404);
  assert.equal(body.error.code, "NOT_FOUND");
});

test("race: revocation waits for a batch holding the credential's lock, and later batches see it", async () => {
  const { org, environmentId } = await setUp();
  const id = (await create(org, { environmentId })).body.credential.id;
  const batch = await hold(org, [[SHARED_LOCK, [id]]]);
  const attempt = revoke(org, id);
  assert.equal(await Promise.race([attempt, delay(300, "waiting")]), "waiting");
  // It is waiting for the advisory lock, not merely slow.
  const [waiting] = await api.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_locks
     WHERE locktype = 'advisory' AND NOT granted AND classid = 2 AND objsubid = 2
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
  );
  assert.equal(waiting?.n, 1);
  await batch.finish();
  const result = await attempt;
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "revoked");

  // A batch that takes the lock after the revocation committed reads it as revoked.
  const revokedAt = await api.database.asApp(
    { "app.tenant_id": org },
    async (client) => {
      await client.query(SHARED_LOCK, [id]);
      const { rows } = await client.query(
        "SELECT revoked_at FROM agent_credentials WHERE id = $1",
        [id],
      );
      return rows[0]?.revoked_at;
    },
  );
  assert.ok(revokedAt instanceof Date);

  // Revoking it again does not wait for batches: a revocation is final.
  const next = await hold(org, [[SHARED_LOCK, [id]]]);
  const again = await revoke(org, id);
  await next.finish();
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, result.body);
});

test("a revocation that cannot get the lock in time fails and changes nothing", async () => {
  const { org, environmentId } = await setUp();
  const id = (await create(org, { environmentId })).body.credential.id;
  const batch = await hold(org, [[SHARED_LOCK, [id]]]);
  // DB_STATEMENT_TIMEOUT_MS, which also bounds lock waits, is 1 second in the test settings.
  const result = await revoke(org, id);
  await batch.finish();
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, "PROCESSING_TIMEOUT");
  const [row] = await api.sql<{ revoked_at: Date | null }>(
    "SELECT revoked_at FROM agent_credentials WHERE id = $1",
    [id],
  );
  assert.equal(row?.revoked_at, null);
  assert.equal((await audit(org, id)).length, 1);
});

test("the lock key is the credential ID's last 32 bits, as a signed integer", async () => {
  const prefix = "0193d5f0-1111-7abc-8def-0123";
  const cases: [string, number][] = [
    [`${prefix}00000001`, 1],
    [`${prefix}7fffffff`, 2_147_483_647],
    [`${prefix}80000000`, -2_147_483_648],
    [`${prefix}ffffffff`, -1],
    [`${prefix.toUpperCase()}ABCDEF01`, 0xabcdef01 | 0],
  ];
  for (const [id, expected] of cases) {
    const [row] = await api.sql<{ key: number }>(
      "SELECT continuityos.agent_credential_lock_key($1) AS key",
      [id],
    );
    assert.equal(row?.key, expected, id);
  }
});

test("the tenant policy is the control API's alone, and it cannot read token hashes", async () => {
  // The ingest role's lookup by hash is the only other policy (ADR-0008, section 5).
  const policies = await api.sql<{ name: string; roles: string[] }>(
    `SELECT policyname AS name, roles::text[] AS roles FROM pg_policies
     WHERE tablename = 'agent_credentials' ORDER BY policyname`,
  );
  assert.deepEqual(policies, [
    { name: "by_agent_token_hash", roles: ["continuityos_ingest"] },
    { name: "tenant_isolation", roles: ["continuityos_app"] },
  ]);

  const { org, environmentId } = await setUp();
  await create(org, { environmentId });
  await assert.rejects(
    api.database.asApp({ "app.tenant_id": org }, (client) =>
      client.query("SELECT token_hash FROM agent_credentials"),
    ),
    /permission denied/,
  );
  // Without a tenant, the runtime role sees no credentials at all.
  const unscoped = await api.database.asApp({}, (client) =>
    client.query("SELECT id FROM agent_credentials"),
  );
  assert.equal(unscoped.rowCount, 0);
});

test("invalid input is rejected", async () => {
  const { org, environmentId } = await setUp();
  for (const body of [
    { name: "", environmentId },
    { name: "   ", environmentId },
    { name: "a".repeat(101), environmentId },
    { name: "a\u0007b", environmentId },
    { name: "a\u202eb", environmentId },
    { name: "a\u2028b", environmentId },
    { name: "Producer", environmentId: "not-a-uuid" },
    { name: "Producer", environmentId, serviceId: "not-a-uuid" },
    { name: "Producer", environmentId, scopes: ["events:write"] },
    { name: "Producer", environmentId, tokenHash: "a".repeat(64) },
  ]) {
    const { status, body: response } = await api.send(
      alice,
      "POST",
      credentials(org),
      body,
    );
    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(response.error.code, "VALIDATION_FAILED");
  }
  const noKey = await api.send(
    alice,
    "POST",
    credentials(org),
    { name: "Producer", environmentId },
    { "idempotency-key": "" },
  );
  assert.equal(noKey.status, 400);
  // Surrounding spaces are trimmed, and a name of exactly 100 characters is accepted.
  const trimmed = await create(org, {
    environmentId,
    name: ` ${"a".repeat(100)} `,
  });
  assert.equal(trimmed.status, 201);
  assert.equal(trimmed.body.credential.name, "a".repeat(100));
  assert.equal(await activeCount(org, environmentId), 1);
});

test("lists are newest first, filter by environment, and cursors keep their filter", async () => {
  const { org, systemId, environmentId } = await setUp();
  const second = (
    await api.send(alice, "POST", `/organizations/${org}/environments`, {
      systemId,
      name: unique("env"),
      kind: "sandbox",
    })
  ).body.id;
  const ids: string[] = [];
  for (const environment of [
    environmentId,
    environmentId,
    second,
    environmentId,
  ])
    ids.push(
      (await create(org, { environmentId: environment })).body.credential.id,
    );

  const page1 = await api.send(alice, "GET", `${credentials(org)}?limit=3`);
  assert.deepEqual(
    page1.body.items.map((item: { id: string }) => item.id),
    [ids[3], ids[2], ids[1]],
  );
  const page2 = await api.send(
    alice,
    "GET",
    `${credentials(org)}?limit=3&cursor=${page1.body.nextCursor}`,
  );
  assert.deepEqual(
    page2.body.items.map((item: { id: string }) => item.id),
    [ids[0]],
  );
  assert.equal(page2.body.nextCursor, null);

  const filtered = await api.send(
    alice,
    "GET",
    `${credentials(org)}?environmentId=${environmentId}&limit=1`,
  );
  assert.deepEqual(
    filtered.body.items.map((item: { id: string }) => item.id),
    [ids[3]],
  );
  const reused = await api.send(
    alice,
    "GET",
    `${credentials(org)}?environmentId=${second}&limit=1&cursor=${filtered.body.nextCursor}`,
  );
  assert.equal(reused.status, 400);
  assert.equal(reused.body.error.code, "INVALID_CURSOR");
});
