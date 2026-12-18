import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTestApi, type TestApi, type User } from "./api.ts";

let api: TestApi;
let alice: User;
let bob: User;
let counter = 0;
before(async () => {
  api = await createTestApi();
  alice = await api.createUser("alice");
  bob = await api.createUser("bob");
});
after(() => api?.close());

const MISSING = "0193d5f0-1111-7abc-8def-0123456789ab";
const LIMIT = 100;
const environments = (org: string) => `/organizations/${org}/environments`;
const services = (org: string) => `/organizations/${org}/services`;
const unique = (prefix: string) => `${prefix}-${++counter}`;

/** An organization with one project and one system, created through the API. */
async function setUp(owner: User = alice) {
  const org = await api.createOrganization(owner);
  const project = await api.send(
    owner,
    "POST",
    `/organizations/${org}/projects`,
    {
      name: "Shop",
      slug: "shop",
    },
  );
  const system = await addSystem(org, project.body.id, owner);
  return { org, projectId: project.body.id as string, systemId: system };
}

async function addSystem(org: string, projectId: string, owner: User = alice) {
  const { status, body } = await api.send(
    owner,
    "POST",
    `/organizations/${org}/systems`,
    { projectId, name: "System", slug: unique("system") },
  );
  assert.equal(status, 201);
  return body.id as string;
}

const addEnvironment = (
  org: string,
  systemId: string,
  extra: object = {},
  caller: User = alice,
) =>
  api.send(caller, "POST", environments(org), {
    systemId,
    name: unique("env"),
    kind: "sandbox",
    ...extra,
  });

async function environmentIn(org: string, systemId: string, caller = alice) {
  const { status, body } = await addEnvironment(org, systemId, {}, caller);
  assert.equal(status, 201);
  return body.id as string;
}

const addService = (org: string, systemId: string, extra: object = {}) =>
  api.send(alice, "POST", services(org), {
    systemId,
    name: unique("service"),
    ...extra,
  });

const count = async (table: string, org: string) => {
  const [row] = await api.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`,
    [org],
  );
  return row?.n;
};

/** Inserts services directly, to bring an organization close to its limit. */
const seedServices = (org: string, systemId: string, n: number) =>
  api.sql(
    `INSERT INTO services (tenant_id, system_id, name)
     SELECT $1, $2, 'seeded-' || i FROM generate_series(1, $3::int) AS i`,
    [org, systemId, n],
  );

const audit = (org: string, resourceId: string) =>
  api.sql<{ action: string; actor_id: string }>(
    "SELECT action, actor_id FROM audit_events WHERE tenant_id = $1 AND resource_id = $2",
    [org, resourceId],
  );

test("an environment is registered with each allowed kind, and audited", async () => {
  const { org, systemId } = await setUp();
  const created = await addEnvironment(org, systemId, {
    name: "sandbox",
    regionLabel: "local",
  });
  assert.equal(created.status, 201);
  const { id, createdAt, updatedAt, ...rest } = created.body;
  assert.deepEqual(rest, {
    systemId,
    name: "sandbox",
    kind: "sandbox",
    regionLabel: "local",
    status: "active",
  });
  assert.equal(createdAt, updatedAt);
  assert.deepEqual(await audit(org, id), [
    { action: "environment.created", actor_id: alice.id },
  ]);
  for (const kind of ["development", "test", "staging"])
    assert.equal((await addEnvironment(org, systemId, { kind })).status, 201);
  const listed = await api.send(alice, "GET", `${environments(org)}?order=asc`);
  assert.deepEqual(listed.body.items[0], created.body);
});

test("production is refused by the API and by the database", async () => {
  const { org, systemId } = await setUp();
  const refused = await addEnvironment(org, systemId, { kind: "production" });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "VALIDATION_FAILED");

  const insert = `INSERT INTO environments (tenant_id, system_id, name, kind)
                  VALUES ($1, $2, 'prod', 'production')`;
  // Neither the runtime role nor the database superuser can store it.
  await assert.rejects(
    api.database.asApp({ "app.tenant_id": org }, (client) =>
      client.query(insert, [org, systemId]),
    ),
    { code: "23514" },
  );
  await assert.rejects(api.sql(insert, [org, systemId]), { code: "23514" });
  assert.equal(await count("environments", org), 0);
});

test("a service is registered with its own system's environments, and audited", async () => {
  const { org, systemId } = await setUp();
  const first = await environmentIn(org, systemId);
  const second = await environmentIn(org, systemId);
  const created = await addService(org, systemId, {
    name: "order-api",
    owner: "Orders team",
    tags: ["tier-1", "tier-1"],
    environmentIds: [second, first.toUpperCase(), second],
  });
  assert.equal(created.status, 201);
  const { id, createdAt, updatedAt, ...rest } = created.body;
  assert.deepEqual(rest, {
    systemId,
    name: "order-api",
    owner: "Orders team",
    tags: ["tier-1"],
    environmentIds: [first, second],
    status: "active",
  });
  assert.deepEqual(await audit(org, id), [
    { action: "service.created", actor_id: alice.id },
  ]);
  const listed = await api.send(alice, "GET", services(org));
  assert.deepEqual(listed.body.items, [created.body]);
  // Owner, tags and environments are optional.
  const plain = await addService(org, systemId);
  assert.deepEqual(
    [plain.body.owner, plain.body.tags, plain.body.environmentIds],
    [null, [], []],
  );
});

test("a service cannot link to another system's environment", async () => {
  const { org, projectId, systemId } = await setUp();
  const otherSystem = await addSystem(org, projectId);
  const foreignInOrg = await environmentIn(org, otherSystem);
  const other = await setUp(bob);
  await api.addMember(other.org, alice, "owner");
  const foreignOrg = await environmentIn(other.org, other.systemId, bob);
  const own = await environmentIn(org, systemId);

  const responses = [];
  for (const environmentId of [foreignInOrg, foreignOrg, MISSING]) {
    const response = await addService(org, systemId, {
      environmentIds: [own, environmentId],
    });
    assert.equal(response.status, 404);
    delete response.body.error.requestId;
    responses.push(response.body);
  }
  // Another system, another organization and no environment at all look the same.
  assert.deepEqual(responses[0], responses[2]);
  assert.deepEqual(responses[1], responses[2]);
  assert.equal(await count("services", org), 0);

  // The database refuses the link too, whichever system it names.
  const service = (await addService(org, systemId)).body.id;
  for (const linkSystem of [systemId, otherSystem])
    await assert.rejects(
      api.database.asApp({ "app.tenant_id": org }, (client) =>
        client.query(
          `INSERT INTO service_environments (tenant_id, system_id, service_id, environment_id)
           VALUES ($1, $2, $3, $4)`,
          [org, linkSystem, service, foreignInOrg],
        ),
      ),
      { code: "23503" },
    );
});

test("names are unique within a system", async () => {
  const { org, projectId, systemId } = await setUp();
  const otherSystem = await addSystem(org, projectId);
  for (const add of [addEnvironment, addService]) {
    assert.equal((await add(org, systemId, { name: "shared" })).status, 201);
    const taken = await add(org, systemId, { name: "shared" });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.error.code, "NAME_TAKEN");
    assert.equal((await add(org, otherSystem, { name: "shared" })).status, 201);
  }
});

test("an archived system accepts no new environments or services", async () => {
  const { org, systemId } = await setUp();
  const environment = await environmentIn(org, systemId);
  const path = `/organizations/${org}/systems/${systemId}`;
  await api.send(alice, "PATCH", path, { status: "archived" });
  for (const response of [
    await addEnvironment(org, systemId),
    await addService(org, systemId, { environmentIds: [environment] }),
  ]) {
    assert.equal(response.status, 409);
    assert.equal(response.body.error.code, "SYSTEM_ARCHIVED");
  }
  await api.send(alice, "PATCH", path, { status: "active" });
  assert.equal((await addEnvironment(org, systemId)).status, 201);
  assert.equal((await addService(org, systemId)).status, 201);
});

/** Runs the statements in a transaction that stays open until `finish` is called. */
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

test("race: an addition while its system is being archived waits, then is refused", async () => {
  for (const add of [addEnvironment, addService]) {
    const { org, systemId } = await setUp();
    const archive = await hold(org, [
      ["UPDATE systems SET status = 'archived' WHERE id = $1", [systemId]],
    ]);
    const attempt = add(org, systemId);
    assert.equal(
      await Promise.race([attempt, delay(200, "waiting")]),
      "waiting",
    );
    await archive.finish();
    const result = await attempt;
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, "SYSTEM_ARCHIVED");
  }
});

test("the organization's services are limited, and another organization is not affected", async () => {
  const { org, systemId } = await setUp();
  await seedServices(org, systemId, LIMIT - 1);
  assert.equal((await addService(org, systemId)).status, 201);
  const refused = await addService(org, systemId);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "SERVICE_LIMIT_REACHED");
  assert.equal(await count("services", org), LIMIT);

  const other = await setUp();
  assert.equal((await addService(other.org, other.systemId)).status, 201);
});

test("race: parallel creates at 99 services produce exactly 100", async () => {
  const { org, systemId } = await setUp();
  await seedServices(org, systemId, LIMIT - 1);
  const results = await Promise.all(
    Array.from({ length: 10 }, () => addService(org, systemId)),
  );
  const statuses = results.map((result) => result.status).sort();
  assert.deepEqual(statuses, [201, ...Array(9).fill(409)]);
  assert.equal(await count("services", org), LIMIT);
});

test("race: a service that waits for a concurrent one sees it in the count", async () => {
  const { org, systemId } = await setUp();
  await seedServices(org, systemId, LIMIT - 1);
  // A concurrent registration of the 100th service, holding the organization lock.
  const concurrent = await hold(org, [
    ["SELECT FROM organizations FOR NO KEY UPDATE", []],
    [
      "INSERT INTO services (tenant_id, system_id, name) VALUES ($1, $2, 'concurrent')",
      [org, systemId],
    ],
  ]);
  const attempt = addService(org, systemId);
  assert.equal(await Promise.race([attempt, delay(200, "waiting")]), "waiting");
  await concurrent.finish();
  const result = await attempt;
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, "SERVICE_LIMIT_REACHED");
  assert.equal(await count("services", org), LIMIT);
});

test("a retried service creation returns the first result, even at the limit", async () => {
  const { org, systemId } = await setUp();
  await seedServices(org, systemId, LIMIT - 1);
  const key = { "idempotency-key": randomUUID() };
  const body = { systemId, name: "last-one" };
  const first = await api.send(alice, "POST", services(org), body, key);
  const again = await api.send(alice, "POST", services(org), body, key);
  assert.equal(first.status, 201);
  assert.deepEqual([again.status, again.replayed], [201, true]);
  assert.deepEqual(again.body, first.body);
  assert.equal(await count("services", org), LIMIT);
});

test("invalid input is rejected", async () => {
  const { org, systemId } = await setUp();
  const valid = { systemId, name: "valid" };
  const cases: [string, object][] = [
    ...[
      valid,
      { ...valid, kind: "prod" },
      { ...valid, kind: "sandbox", name: "Not Valid" },
      { ...valid, kind: "sandbox", regionLabel: "" },
      { ...valid, kind: "sandbox", regionLabel: "x".repeat(64) },
      { ...valid, kind: "sandbox", status: "archived" },
      { name: "valid", kind: "sandbox" },
    ].map((body): [string, object] => [environments(org), body]),
    ...[
      { ...valid, environmentIds: ["not-a-uuid"] },
      { ...valid, environmentIds: Array.from({ length: 21 }, randomUUID) },
      { ...valid, environmentIds: "all" },
      { ...valid, tags: ["Upper"] },
      { ...valid, owner: "" },
      { ...valid, metadata: {} },
      { name: "valid" },
    ].map((body): [string, object] => [services(org), body]),
  ];
  for (const [path, body] of cases) {
    const { status } = await api.send(alice, "POST", path, body);
    assert.equal(status, 400, `${path} ${JSON.stringify(body)}`);
  }
  for (const path of [
    `${environments(org)}?projectId=x`,
    `${services(org)}?environmentId=x`,
  ])
    assert.equal((await api.send(alice, "GET", path)).status, 400, path);
  // There is nothing to change after registration.
  assert.equal(
    (await api.send(alice, "PATCH", `${services(org)}/${MISSING}`, {})).status,
    404,
  );
});

test("lists filter by system, project and environment, and cursors keep their filters", async () => {
  const { org, projectId, systemId } = await setUp();
  const otherProject = await api.send(
    alice,
    "POST",
    `/organizations/${org}/projects`,
    { name: "Other", slug: "other" },
  );
  const elsewhere = await addSystem(org, otherProject.body.id);
  const mine = [
    await environmentIn(org, systemId),
    await environmentIn(org, systemId),
    await environmentIn(org, systemId),
  ];
  await environmentIn(org, elsewhere);
  const ids = (body: { items: { id: string }[] }) =>
    body.items.map((item) => item.id);

  const bySystem = await api.send(
    alice,
    "GET",
    `${environments(org)}?systemId=${systemId}&order=asc`,
  );
  assert.deepEqual(ids(bySystem.body), mine);
  const byProject = await api.send(
    alice,
    "GET",
    `${environments(org)}?projectId=${projectId}&order=asc`,
  );
  assert.deepEqual(ids(byProject.body), mine);

  const linked = (
    await addService(org, systemId, { environmentIds: [mine[0]] })
  ).body.id;
  await addService(org, systemId);
  const byEnvironment = await api.send(
    alice,
    "GET",
    `${services(org)}?environmentId=${mine[0]}`,
  );
  assert.deepEqual(ids(byEnvironment.body), [linked]);

  const page = await api.send(
    alice,
    "GET",
    `${environments(org)}?systemId=${systemId}&limit=1`,
  );
  const cursor = encodeURIComponent(page.body.nextCursor);
  for (const path of [
    `${environments(org)}?cursor=${cursor}`,
    `${environments(org)}?systemId=${elsewhere}&cursor=${cursor}`,
    `${services(org)}?systemId=${systemId}&cursor=${cursor}`,
  ]) {
    const { status, body } = await api.send(alice, "GET", path);
    assert.equal(status, 400, path);
    assert.equal(body.error.code, "INVALID_CURSOR");
  }
  const next = await api.send(
    alice,
    "GET",
    `${environments(org)}?systemId=${systemId}&limit=1&cursor=${cursor}`,
  );
  assert.deepEqual(ids(next.body), [mine[1]]);
});
