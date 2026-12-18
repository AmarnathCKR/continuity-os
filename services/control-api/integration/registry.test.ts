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
const projects = (org: string) => `/organizations/${org}/projects`;
const systems = (org: string) => `/organizations/${org}/systems`;
const unique = (prefix: string) => `${prefix}-${++counter}`;

async function createProject(org: string, extra: object = {}) {
  const { status, body } = await api.send(alice, "POST", projects(org), {
    name: "Project",
    slug: unique("project"),
    ...extra,
  });
  assert.equal(status, 201, JSON.stringify(body));
  return body;
}

const addSystem = (org: string, projectId: string, extra: object = {}) =>
  api.send(alice, "POST", systems(org), {
    projectId,
    name: "System",
    slug: unique("system"),
    ...extra,
  });

const audit = (org: string, resourceId: string) =>
  api.sql<{ action: string; actor_id: string; metadata: unknown }>(
    `SELECT action, actor_id, metadata FROM audit_events
     WHERE tenant_id = $1 AND resource_id = $2 ORDER BY id`,
    [org, resourceId],
  );

const systemCount = async (projectId: string) => {
  const [row] = await api.sql<{ n: number }>(
    "SELECT count(*)::int AS n FROM systems WHERE project_id = $1",
    [projectId],
  );
  return row?.n;
};

test("a project is created, read back and audited", async () => {
  const org = await api.createOrganization(alice);
  const created = await api.send(alice, "POST", projects(org), {
    name: "  Checkout  ",
    slug: "checkout",
    description: "Orders and payments",
  });
  assert.equal(created.status, 201);
  const { id, createdAt, updatedAt, ...rest } = created.body;
  assert.deepEqual(rest, {
    name: "Checkout",
    slug: "checkout",
    description: "Orders and payments",
    status: "active",
  });
  assert.equal(createdAt, updatedAt);
  assert.deepEqual(
    (await api.send(alice, "GET", `${projects(org)}/${id}`)).body,
    created.body,
  );
  assert.deepEqual(await audit(org, id), [
    { action: "project.created", actor_id: alice.id, metadata: {} },
  ]);
});

test("a system is registered with its owner and tags, and audited", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const created = await addSystem(org, project.id, {
    slug: "sample-commerce",
    owner: "Payments team",
    tags: ["tier-1", "payments", "tier-1"],
  });
  assert.equal(created.status, 201);
  const { id, createdAt, updatedAt, ...rest } = created.body;
  assert.deepEqual(rest, {
    projectId: project.id,
    name: "System",
    slug: "sample-commerce",
    owner: "Payments team",
    tags: ["tier-1", "payments"],
    status: "active",
  });
  assert.deepEqual(
    (await api.send(alice, "GET", `${systems(org)}/${id}`)).body,
    created.body,
  );
  assert.deepEqual(await audit(org, id), [
    { action: "system.created", actor_id: alice.id, metadata: {} },
  ]);
  // Owner and tags are optional.
  const plain = await addSystem(org, project.id);
  assert.deepEqual([plain.body.owner, plain.body.tags], [null, []]);
});

test("slugs are unique within an organization, including archived records", async () => {
  const org = await api.createOrganization(alice);
  const first = await createProject(org, { slug: "shared" });
  const second = await createProject(org);
  const taken = await api.send(alice, "POST", projects(org), {
    name: "Again",
    slug: "shared",
  });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, "SLUG_TAKEN");

  // System slugs are unique across all projects of the organization.
  assert.equal((await addSystem(org, first.id, { slug: "shop" })).status, 201);
  const duplicate = await addSystem(org, second.id, { slug: "shop" });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "SLUG_TAKEN");

  await api.send(alice, "PATCH", `${projects(org)}/${first.id}`, {
    status: "archived",
  });
  const archivedSlug = await api.send(alice, "POST", projects(org), {
    name: "Reuse",
    slug: "shared",
  });
  assert.equal(archivedSlug.status, 409);

  // Another organization may use the same slugs.
  const other = await api.createOrganization(bob);
  const elsewhere = await api.send(bob, "POST", projects(other), {
    name: "Shared",
    slug: "shared",
  });
  assert.equal(elsewhere.status, 201);
  const otherSystem = await api.send(bob, "POST", systems(other), {
    projectId: elsewhere.body.id,
    name: "Shop",
    slug: "shop",
  });
  assert.equal(otherSystem.status, 201);
});

test("race: parallel creates with one slug make exactly one record", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const projectResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      api.send(alice, "POST", projects(org), { name: "P", slug: "same" }),
    ),
  );
  const systemResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      addSystem(org, project.id, { slug: "same" }),
    ),
  );
  for (const results of [projectResults, systemResults]) {
    assert.deepEqual(
      results.map((result) => result.status).sort(),
      [201, 409, 409, 409, 409],
    );
    for (const result of results.filter(({ status }) => status === 409))
      assert.equal(result.body.error.code, "SLUG_TAKEN");
  }
});

test("a parent project from another organization is not found", async () => {
  const org = await api.createOrganization(alice);
  const other = await api.createOrganization(bob);
  await api.addMember(other, alice, "owner");
  const foreign = (
    await api.send(bob, "POST", projects(other), { name: "F", slug: "f" })
  ).body;

  const crossed = await addSystem(org, foreign.id);
  const missing = await addSystem(org, MISSING);
  assert.equal(crossed.status, 404);
  delete crossed.body.error.requestId;
  delete missing.body.error.requestId;
  assert.deepEqual(crossed.body, missing.body);
  assert.equal(
    (await api.send(alice, "GET", `${projects(org)}/${foreign.id}`)).status,
    404,
  );
  assert.equal(await systemCount(foreign.id), 0);
});

test("an archived project keeps its systems but accepts no new ones until restored", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const existing = (await addSystem(org, project.id)).body;

  const archived = await api.send(
    alice,
    "PATCH",
    `${projects(org)}/${project.id}`,
    { status: "archived" },
  );
  assert.equal(archived.status, 200);
  assert.equal(archived.body.status, "archived");
  const refused = await addSystem(org, project.id);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "PROJECT_ARCHIVED");
  const kept = await api.send(alice, "GET", `${systems(org)}/${existing.id}`);
  assert.equal(kept.body.status, "active");

  await api.send(alice, "PATCH", `${projects(org)}/${project.id}`, {
    status: "active",
  });
  assert.equal((await addSystem(org, project.id)).status, 201);
  assert.deepEqual(
    (await audit(org, project.id)).map((event) => event.metadata),
    [{}, { changedFields: ["status"] }, { changedFields: ["status"] }],
  );
});

/** Archives a project in a transaction that stays open until `finish` is called. */
async function beginArchive(org: string, projectId: string) {
  let finish = () => {};
  let started = () => {};
  const archived = new Promise<void>((resolve) => {
    started = resolve;
  });
  const done = api.database.asApp({ "app.tenant_id": org }, async (client) => {
    await client.query(
      "UPDATE projects SET status = 'archived', updated_at = now() WHERE id = $1",
      [projectId],
    );
    await new Promise<void>((resolve) => {
      finish = resolve;
      started();
    });
  });
  await Promise.race([archived, done]);
  return {
    async finish() {
      finish();
      await done;
    },
  };
}

test("race: a system added while its project is being archived waits, then is refused", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const archive = await beginArchive(org, project.id);
  const attempt = addSystem(org, project.id);
  // The foreign key alone would let the insert finish here, before the archive commits.
  const early = await Promise.race([attempt, delay(200, "waiting")]);
  assert.equal(early, "waiting");
  await archive.finish();
  const result = await attempt;
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, "PROJECT_ARCHIVED");
  assert.equal(await systemCount(project.id), 0);
});

test("race: a change that waits for another one audits only what it changed itself", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const archive = await beginArchive(org, project.id);
  const attempt = api.send(alice, "PATCH", `${projects(org)}/${project.id}`, {
    status: "archived",
  });
  await delay(200);
  await archive.finish();
  const result = await attempt;
  assert.equal(result.status, 200);
  assert.equal(result.body.status, "archived");
  // It read the project after locking it, so it saw the archive and changed nothing.
  assert.deepEqual(
    (await audit(org, project.id)).map((event) => event.action),
    ["project.created"],
  );
});

test("race: archiving and adding at once never leave a system added after the archive", async () => {
  for (let round = 0; round < 5; round += 1) {
    const org = await api.createOrganization(alice);
    const project = await createProject(org);
    const [archived, added] = await Promise.all([
      api.send(alice, "PATCH", `${projects(org)}/${project.id}`, {
        status: "archived",
      }),
      addSystem(org, project.id),
    ]);
    assert.equal(archived.status, 200);
    // Either the system committed first and the archive waited for it, or the archive came first.
    assert.ok([201, 409].includes(added.status), String(added.status));
    assert.equal(await systemCount(project.id), added.status === 201 ? 1 : 0);
  }
});

test("changes are audited by field name, and a repeated change adds nothing", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const path = `${projects(org)}/${project.id}`;
  const changed = await api.send(alice, "PATCH", path, {
    name: "Renamed",
    description: "Now described",
  });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.body.updatedAt, changed.body.createdAt);
  await api.send(alice, "PATCH", path, { name: "Renamed" });
  // An empty description removes it.
  const cleared = await api.send(alice, "PATCH", path, { description: "" });
  assert.equal(cleared.body.description, null);
  assert.deepEqual(
    (await audit(org, project.id)).map((event) => event.metadata),
    [
      {},
      { changedFields: ["name", "description"] },
      { changedFields: ["description"] },
    ],
  );

  const system = (
    await addSystem(org, project.id, { owner: "Team", tags: ["a"] })
  ).body;
  const systemPath = `${systems(org)}/${system.id}`;
  const updated = await api.send(alice, "PATCH", systemPath, {
    owner: null,
    tags: ["b", "a", "b"],
    status: "archived",
  });
  assert.deepEqual(
    [updated.body.owner, updated.body.tags, updated.body.status],
    [null, ["b", "a"], "archived"],
  );
  await api.send(alice, "PATCH", systemPath, { tags: ["b", "a"] });
  assert.deepEqual(
    (await audit(org, system.id)).map((event) => event.metadata),
    [{}, { changedFields: ["owner", "tags", "status"] }],
  );
});

test("invalid input is rejected", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const system = (await addSystem(org, project.id)).body;
  const valid = { name: "Valid", slug: "valid" };
  const cases: [string, string, object][] = [
    ...[
      {},
      { ...valid, slug: "Not-Lower" },
      { ...valid, slug: "a".repeat(64) },
      { ...valid, name: "x".repeat(101) },
      { ...valid, name: "line\nbreak" },
      { ...valid, description: "x".repeat(1_001) },
      { ...valid, description: "nul\u0000" },
      { ...valid, status: "archived" },
      { ...valid, tenantId: org },
    ].map((body): [string, string, object] => ["POST", projects(org), body]),
    ...[{}, { slug: "new-slug" }, { status: "deleted" }, { name: "" }].map(
      (body): [string, string, object] => [
        "PATCH",
        `${projects(org)}/${project.id}`,
        body,
      ],
    ),
    ...[
      valid,
      { ...valid, projectId: "not-a-uuid" },
      { ...valid, projectId: project.id, owner: "" },
      { ...valid, projectId: project.id, owner: "x".repeat(101) },
      { ...valid, projectId: project.id, tags: "tier-1" },
      { ...valid, projectId: project.id, tags: ["Upper"] },
      { ...valid, projectId: project.id, tags: ["x".repeat(51)] },
      {
        ...valid,
        projectId: project.id,
        tags: Array.from({ length: 21 }, (_, index) => `t${index}`),
      },
    ].map((body): [string, string, object] => ["POST", systems(org), body]),
    ...[{}, { projectId: project.id }, { slug: "new" }].map(
      (body): [string, string, object] => [
        "PATCH",
        `${systems(org)}/${system.id}`,
        body,
      ],
    ),
  ];
  for (const [method, path, body] of cases) {
    const { status } = await api.send(alice, method, path, body);
    assert.equal(status, 400, `${method} ${JSON.stringify(body)}`);
  }
  for (const query of ["order=up", "status=deleted", "projectId=x"])
    assert.equal(
      (await api.send(alice, "GET", `${systems(org)}?${query}`)).status,
      400,
      query,
    );
  assert.equal(
    (await api.send(alice, "GET", `${projects(org)}/not-a-uuid`)).status,
    400,
  );
  for (const path of [
    `${projects(org)}/${MISSING}`,
    `${systems(org)}/${MISSING}`,
  ])
    assert.equal((await api.send(alice, "GET", path)).status, 404);
});

/** Follows every cursor and returns the IDs in the order received. */
async function listAll(path: string, query: string) {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const next: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const { status, body } = await api.send(
      alice,
      "GET",
      `${path}?limit=2&${query}${next}`,
    );
    assert.equal(status, 200);
    ids.push(...body.items.map((item: { id: string }) => item.id));
    cursor = body.nextCursor;
  } while (cursor);
  return ids;
}

test("lists are paged in either order and filtered", async () => {
  const org = await api.createOrganization(alice);
  const created: string[] = [];
  for (let index = 0; index < 3; index += 1)
    created.push((await createProject(org)).id);
  const [first, second] = created as [string, string, string];
  await api.send(alice, "PATCH", `${projects(org)}/${second}`, {
    status: "archived",
  });

  assert.deepEqual(await listAll(projects(org), ""), [...created].reverse());
  assert.deepEqual(await listAll(projects(org), "order=asc"), created);
  assert.deepEqual(await listAll(projects(org), "status=archived"), [second]);

  const inFirst = [
    (await addSystem(org, first)).body.id,
    (await addSystem(org, first)).body.id,
    (await addSystem(org, first)).body.id,
  ];
  await addSystem(org, created[2] as string);
  assert.deepEqual(
    await listAll(systems(org), `projectId=${first}&order=asc`),
    inFirst,
  );
  assert.equal((await listAll(systems(org), "")).length, 4);
});

test("a cursor works only with the organization, filters and order it was made for", async () => {
  const org = await api.createOrganization(alice);
  const other = await api.createOrganization(alice);
  const project = await createProject(org);
  for (let index = 0; index < 2; index += 1) {
    await createProject(org);
    await createProject(other);
    await addSystem(org, project.id);
  }
  const cursorOf = async (path: string) => {
    const { body } = await api.send(alice, "GET", `${path}&limit=1`);
    assert.ok(body.nextCursor);
    return encodeURIComponent(body.nextCursor);
  };
  const projectCursor = await cursorOf(`${projects(org)}?order=desc`);
  const filteredCursor = await cursorOf(
    `${systems(org)}?projectId=${project.id}`,
  );
  // Only the caller's organization changes, and the caller belongs to both.
  for (const path of [
    `${projects(org)}?cursor=x${projectCursor}`,
    `${projects(org)}?cursor=${projectCursor.slice(0, -2)}`,
    `${projects(other)}?cursor=${projectCursor}`,
    `${projects(org)}?cursor=${projectCursor}&status=active`,
    `${projects(org)}?cursor=${projectCursor}&order=asc`,
    `${systems(org)}?cursor=${projectCursor}`,
    `${systems(org)}?cursor=${filteredCursor}`,
  ]) {
    const { status, body } = await api.send(alice, "GET", path);
    assert.equal(status, 400, path);
    assert.equal(body.error.code, "INVALID_CURSOR", path);
  }
  // The same request with its own cursor works.
  const valid = await api.send(
    alice,
    "GET",
    `${projects(org)}?order=desc&limit=1&cursor=${projectCursor}`,
  );
  assert.equal(valid.status, 200);
});

test("a creation is retried with its Idempotency-Key, including after a refusal", async () => {
  const org = await api.createOrganization(alice);
  const project = await createProject(org);
  const key = { "idempotency-key": randomUUID() };
  const body = { projectId: project.id, name: "Once", slug: "once" };
  const path = `${projects(org)}/${project.id}`;

  await api.send(alice, "PATCH", path, { status: "archived" });
  const refused = await api.send(alice, "POST", systems(org), body, key);
  assert.equal(refused.status, 409);
  await api.send(alice, "PATCH", path, { status: "active" });

  const first = await api.send(alice, "POST", systems(org), body, key);
  const again = await api.send(alice, "POST", systems(org), body, key);
  assert.equal(first.status, 201);
  assert.deepEqual([again.status, again.replayed], [201, true]);
  assert.deepEqual(again.body, first.body);
  assert.equal(await systemCount(project.id), 1);

  const changed = await api.send(
    alice,
    "POST",
    systems(org),
    { ...body, name: "Twice" },
    key,
  );
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, "IDEMPOTENCY_KEY_REUSED");
});
