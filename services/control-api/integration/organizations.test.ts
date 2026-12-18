import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { recordAudit } from "../src/audit.ts";
import { authorizeRead, authorizeWrite } from "../src/auth/authorization.ts";
import { Idempotency } from "../src/idempotency.ts";
import { createOrganization } from "../src/modules/organizations/organizations.ts";
import { createTestApi, type TestApi, type User } from "./api.ts";

let api: TestApi;
let alice: User;
let bob: User;
before(async () => {
  api = await createTestApi();
  alice = await api.createUser("alice");
  bob = await api.createUser("bob");
});
after(() => api?.close());

const audit = (organizationId: string) =>
  api.sql<Record<string, unknown>>(
    `SELECT actor_id, action, resource_id, request_id, metadata
     FROM audit_events WHERE tenant_id = $1 ORDER BY id`,
    [organizationId],
  );
const path = (organizationId: string) => `/organizations/${organizationId}`;

test("creating an organization makes the caller its owner and is audited", async () => {
  const created = await api.send(alice, "POST", "/organizations", {
    name: "  Acme  ",
    slug: "acme",
  });
  assert.equal(created.status, 201);
  const { id, createdAt, updatedAt, ...rest } = created.body;
  assert.deepEqual(rest, {
    name: "Acme",
    slug: "acme",
    status: "active",
    role: "owner",
  });
  assert.equal(createdAt, updatedAt);
  assert.deepEqual((await api.send(alice, "GET", path(id))).body, created.body);
  assert.deepEqual(await audit(id), [
    {
      actor_id: alice.id,
      action: "organization.created",
      resource_id: id,
      request_id: created.requestId,
      metadata: {},
    },
  ]);
});

test("the organization, owner and audit record are created together or not at all", async () => {
  const count = async () => {
    const [row] = await api.sql<{ n: number }>(
      `SELECT (SELECT count(*) FROM organizations) + (SELECT count(*) FROM memberships) AS n`,
    );
    return row?.n;
  };
  const before = await count();
  // The audit record comes last, and an invalid request ID makes it fail.
  await assert.rejects(
    createOrganization(
      api.tenants,
      new Idempotency(24),
      { userId: alice.id, requestId: "not-a-uuid" },
      { name: "Half", slug: "half" },
      "half-key",
    ),
  );
  assert.equal(await count(), before);
});

test("two organizations may use the same slug", async () => {
  for (const user of [alice, bob]) {
    const { status } = await api.send(user, "POST", "/organizations", {
      name: "Same",
      slug: "same",
    });
    assert.equal(status, 201);
  }
});

test("invalid input is rejected", async () => {
  const valid = { name: "Valid", slug: "valid" };
  for (const body of [
    {},
    { ...valid, name: "   " },
    { ...valid, name: "x".repeat(101) },
    { ...valid, name: "nul\u0000" },
    { ...valid, name: "line\nbreak" },
    { ...valid, slug: "Not-Lower" },
    { ...valid, slug: "-edge" },
    { ...valid, slug: "a".repeat(64) },
    { ...valid, id: alice.id },
    { ...valid, role: "owner" },
  ]) {
    const { status } = await api.send(alice, "POST", "/organizations", body);
    assert.equal(status, 400, JSON.stringify(body));
  }
  const id = await api.createOrganization(alice);
  for (const body of [{}, { name: "Ok", status: "archived" }, { slug: "new" }])
    assert.equal((await api.send(alice, "PATCH", path(id), body)).status, 400);
  assert.equal((await api.send(alice, "GET", path("not-a-uuid"))).status, 400);
});

test("a rename is audited by field name, without the value", async () => {
  const id = await api.createOrganization(alice, "Before");
  const renamed = await api.send(alice, "PATCH", path(id), { name: "After" });
  assert.equal(renamed.body.name, "After");
  assert.notEqual(renamed.body.updatedAt, renamed.body.createdAt);
  const [, event] = await audit(id);
  assert.equal(event?.action, "organization.updated");
  assert.deepEqual(event?.metadata, { changedFields: ["name"] });

  // Repeating it changes nothing, so it adds no record.
  await api.send(alice, "PATCH", path(id), { name: "After" });
  assert.equal((await audit(id)).length, 2);
});

test("the organization list is paged, newest first, and only the caller's", async () => {
  const carol = await api.createUser("carol");
  const created: string[] = [];
  for (let index = 0; index < 5; index += 1)
    created.unshift(await api.createOrganization(carol, `Org ${index}`));
  await api.addMember(await api.createOrganization(bob), carol, "viewer");
  await api.sql(
    "UPDATE memberships SET status = 'disabled' WHERE user_id = $1 AND role = 'viewer'",
    [carol.id],
  );

  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const { status, body } = await api.send(
      carol,
      "GET",
      `/me/organizations?limit=2${query}`,
    );
    assert.equal(status, 200);
    seen.push(...body.items.map((item: { id: string }) => item.id));
    cursor = body.nextCursor;
    pages += 1;
  } while (cursor);
  assert.deepEqual(seen, created);
  assert.equal(pages, 3);
});

test("a cursor cannot be used by someone else or changed", async () => {
  const dave = await api.createUser("dave");
  for (let index = 0; index < 2; index += 1) await api.createOrganization(dave);
  const list = (user: User, query: string) =>
    api.send(user, "GET", `/me/organizations?${query}`);
  const { nextCursor } = (await list(dave, "limit=1")).body;
  assert.ok(nextCursor);
  for (const [user, query] of [
    [alice, `cursor=${nextCursor}`],
    [dave, `cursor=x${nextCursor}`],
    [dave, "cursor=abc"],
  ] as const) {
    const { status, body } = await list(user, query);
    assert.equal(status, 400);
    assert.equal(body.error.code, "INVALID_CURSOR");
  }
  for (const query of ["limit=0", "limit=101", "limit=x", "offset=5"])
    assert.equal((await list(dave, query)).status, 400, query);
});

/** Starts a membership change and leaves it uncommitted until `finish` is called. */
async function beginMembershipChange(
  organizationId: string,
  user: User,
  change: string,
  options: { lockOrganization?: boolean } = {},
) {
  let finish = () => {};
  let started = () => {};
  const changed = new Promise<void>((resolve) => {
    started = resolve;
  });
  const done = api.database.asApp(
    { "app.tenant_id": organizationId },
    async (client) => {
      if (options.lockOrganization)
        await client.query("SELECT FROM organizations FOR NO KEY UPDATE");
      await client.query(
        `UPDATE memberships SET ${change} WHERE user_id = $1`,
        [user.id],
      );
      await new Promise<void>((resolve) => {
        finish = resolve;
        started();
      });
    },
  );
  await Promise.race([changed, done]);
  return {
    async finish() {
      finish();
      await done;
    },
  };
}

test("race: revoking access waits for a change that is already running", async () => {
  const id = await api.createOrganization(alice);
  await api.addMember(id, bob, "admin");
  const events: string[] = [];
  let revocation: Promise<unknown> | undefined;
  await authorizeWrite(
    api.tenants,
    { userId: bob.id, organizationId: id, permission: "registry:write" },
    async () => {
      revocation = api.database
        .asApp({ "app.tenant_id": id }, (client) =>
          client.query(
            "UPDATE memberships SET status = 'disabled' WHERE user_id = $1",
            [bob.id],
          ),
        )
        .then(() => events.push("revoked"));
      await delay(200);
      events.push("change finished");
    },
  );
  await revocation;
  assert.deepEqual(events, ["change finished", "revoked"]);
  const next = await api.send(bob, "PATCH", path(id), { name: "Too late" });
  assert.equal(next.status, 404);
});

for (const [change, status] of [
  ["status = 'disabled'", 404],
  ["role = 'viewer'", 403],
] as const) {
  test(`race: a change that starts during "${change}" is refused`, async () => {
    const id = await api.createOrganization(alice, "Unchanged");
    await api.addMember(id, bob, "admin");
    const revocation = await beginMembershipChange(id, bob, change);
    const attempt = api.send(bob, "PATCH", path(id), { name: "Sneaked in" });
    await delay(200);
    await revocation.finish();
    assert.equal((await attempt).status, status);
    assert.equal(
      (await api.send(alice, "GET", path(id))).body.name,
      "Unchanged",
    );
  });
}

test("race: renaming and changing the same admin do not deadlock", async () => {
  const id = await api.createOrganization(alice);
  await api.addMember(id, bob, "admin");
  let rename: ReturnType<typeof api.send> | undefined;
  await api.database.asApp({ "app.tenant_id": id }, async (client) => {
    await client.query("SELECT FROM organizations FOR NO KEY UPDATE");
    // Gives the rename time to take its first lock. In the wrong order, that lock is the membership.
    rename = api.send(bob, "PATCH", path(id), { name: "Renamed" });
    await delay(200);
    await client.query(
      "UPDATE memberships SET updated_at = now() WHERE user_id = $1",
      [bob.id],
    );
  });
  assert.equal((await rename)?.status, 200);
});

test("race: managing a member during that member's own write does not deadlock", async () => {
  const id = await api.createOrganization(alice);
  await api.addMember(id, bob, "admin");
  let management: Promise<unknown> | undefined;
  await authorizeWrite(
    api.tenants,
    { userId: bob.id, organizationId: id, permission: "registry:write" },
    async (tx) => {
      management = authorizeWrite(
        api.tenants,
        {
          userId: alice.id,
          organizationId: id,
          permission: "members:manage",
          lockOrganization: true,
        },
        (other) =>
          other
            .updateTable("memberships")
            .set({ role: "viewer" })
            .where("tenant_id", "=", id)
            .where("user_id", "=", bob.id)
            .execute(),
      );
      await delay(200);
      // References the organization, which the other transaction has locked by now.
      await recordAudit(
        tx,
        { userId: bob.id, requestId: id },
        {
          tenantId: id,
          action: "test.written",
          resourceType: "test",
          resourceId: id,
        },
      );
    },
  );
  await management;
  const next = await api.send(bob, "PATCH", path(id), { name: "Demoted" });
  assert.equal(next.status, 403);
});

test("a read without the permission is refused", async () => {
  const id = await api.createOrganization(alice);
  await api.addMember(id, bob, "auditor");
  await assert.rejects(
    authorizeRead(
      api.tenants,
      { userId: bob.id, organizationId: id, permission: "members:read" },
      async () => assert.fail("must not run"),
    ),
    { code: "FORBIDDEN" },
  );
});

test("an outsider is refused at once, without waiting for or taking locks", async () => {
  const id = await api.createOrganization(alice);
  const change = await beginMembershipChange(id, alice, "role = 'owner'", {
    lockOrganization: true,
  });
  try {
    const attempt = api.send(bob, "PATCH", path(id), { name: "Blocked" });
    const result = await Promise.race([attempt, delay(500, "waited")]);
    assert.notEqual(result, "waited");
    assert.equal((await attempt).status, 404);
  } finally {
    await change.finish();
  }
});
