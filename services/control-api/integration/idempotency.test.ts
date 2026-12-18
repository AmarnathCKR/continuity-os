import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { authorizeWrite } from "../src/auth/authorization.ts";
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

const create = (
  user: User,
  key: string,
  body: object = { name: "Acme", slug: "acme" },
) => api.send(user, "POST", "/organizations", body, { "idempotency-key": key });

const count = async (table: string, userId: string) => {
  const [row] = await api.sql<{ n: number }>(
    table === "organizations"
      ? `SELECT count(*)::int AS n FROM memberships WHERE user_id = $1`
      : `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`,
    [userId],
  );
  return row?.n;
};

test("a creation needs a valid Idempotency-Key", async () => {
  const body = { name: "Acme", slug: "acme" };
  const missing = await api.send(alice, "POST", "/organizations", body, {
    "idempotency-key": "",
  });
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body.error.details, [
    { path: "headers.idempotency-key", code: "invalid_format" },
  ]);
  for (const key of ["has space", "x".repeat(256), "naïve"]) {
    assert.equal((await create(alice, key)).status, 400, key);
  }
});

test("a retry returns the first result and changes nothing", async () => {
  const user = await api.createUser("retry");
  const first = await create(user, "retry-1");
  const second = await create(user, "retry-1");
  assert.equal(first.status, 201);
  assert.equal(first.replayed, false);
  assert.equal(second.status, 201);
  assert.equal(second.replayed, true);
  assert.deepEqual(second.body, first.body);
  assert.equal(await count("organizations", user.id), 1);
  const [audit] = await api.sql<{ n: number }>(
    "SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1",
    [first.body.id],
  );
  assert.equal(audit?.n, 1);
});

test("the same request with fields in another order is a retry", async () => {
  const user = await api.createUser("order");
  const first = await create(user, "order-1", { name: "Acme", slug: "acme" });
  const second = await create(user, "order-1", { slug: "acme", name: "Acme" });
  assert.equal(second.replayed, true);
  assert.equal(second.body.id, first.body.id);
});

test("a key reused for a different request is refused", async () => {
  const user = await api.createUser("reuse");
  await create(user, "reuse-1", { name: "First", slug: "first" });
  const conflict = await create(user, "reuse-1", {
    name: "Second",
    slug: "second",
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(await count("organizations", user.id), 1);
});

test("keys belong to one user", async () => {
  const first = await create(alice, "shared-key");
  const second = await create(bob, "shared-key");
  assert.equal(second.status, 201);
  assert.equal(second.replayed, false);
  assert.notEqual(second.body.id, first.body.id);
  // Neither can read the other's stored response.
  const visible = await api.database.asApp(
    { "app.user_id": bob.id },
    async (client) =>
      (await client.query("SELECT user_id FROM user_idempotency_keys")).rows,
  );
  assert.ok(visible.every((row) => row.user_id === bob.id));
});

test("parallel requests with one key create one organization", async () => {
  const user = await api.createUser("parallel");
  const results = await Promise.all(
    Array.from({ length: 10 }, () => create(user, "parallel-1")),
  );
  assert.ok(results.every((result) => result.status === 201));
  assert.equal(new Set(results.map((result) => result.body.id)).size, 1);
  assert.equal(results.filter((result) => !result.replayed).length, 1);
  assert.equal(await count("organizations", user.id), 1);
});

test("a failed request leaves no key, so it can be retried", async () => {
  const user = await api.createUser("failed");
  const idempotency = new Idempotency(24);
  const input = { name: "Retry", slug: "retry" };
  // An invalid request ID makes the audit record, the last step, fail.
  await assert.rejects(
    createOrganization(
      api.tenants,
      idempotency,
      { userId: user.id, requestId: "not-a-uuid" },
      input,
      "failed-1",
    ),
  );
  assert.equal(await count("user_idempotency_keys", user.id), 0);
  const retried = await createOrganization(
    api.tenants,
    idempotency,
    { userId: user.id, requestId: "0193d5f0-1111-7abc-8def-0123456789ab" },
    input,
    "failed-1",
  );
  assert.equal(retried.replayed, false);
  assert.equal(await count("organizations", user.id), 1);
});

test("an expired key can be used again", async () => {
  const user = await api.createUser("expired");
  await create(user, "expired-1", { name: "Old", slug: "old" });
  await api.sql(
    "UPDATE user_idempotency_keys SET expires_at = now() - interval '1 second' WHERE user_id = $1",
    [user.id],
  );
  const fresh = await create(user, "expired-1", { name: "New", slug: "new" });
  assert.equal(fresh.status, 201);
  assert.equal(fresh.replayed, false);
  assert.equal(fresh.body.name, "New");
  assert.equal(await count("organizations", user.id), 2);
  assert.equal(await count("user_idempotency_keys", user.id), 1);
});

test("keys expire after the configured time", async () => {
  const user = await api.createUser("retention");
  await create(user, "retention-1");
  const [row] = await api.sql<{ hours: number }>(
    `SELECT round(extract(epoch FROM expires_at - created_at) / 3600)::int AS hours
     FROM user_idempotency_keys WHERE user_id = $1`,
    [user.id],
  );
  assert.equal(row?.hours, 24);
});

test("in an organization, a revoked member cannot replay a stored result", async () => {
  const id = await api.createOrganization(alice);
  await api.addMember(id, bob, "admin");
  const idempotency = new Idempotency(24);
  const write = (user: User) =>
    authorizeWrite(
      api.tenants,
      { userId: user.id, organizationId: id, permission: "registry:write" },
      (tx) =>
        idempotency.run(
          tx,
          { tenantId: id, userId: user.id },
          { key: "k-1", operation: "testWrite", input: { value: 1 } },
          async () => ({ status: 201, body: { createdBy: user.name } }),
        ),
    );
  assert.equal((await write(bob)).replayed, false);
  assert.deepEqual(await write(bob), {
    status: 201,
    body: { createdBy: "bob" },
    replayed: true,
  });
  // Another member with the same key runs their own request.
  assert.deepEqual((await write(alice)).body, { createdBy: "alice" });

  // Neither member can read the other's stored results.
  const visible = await api.database.asApp(
    { "app.tenant_id": id, "app.user_id": alice.id },
    async (client) =>
      (await client.query("SELECT user_id FROM idempotency_keys")).rows,
  );
  assert.deepEqual(visible, [{ user_id: alice.id }]);

  await api.sql(
    "UPDATE memberships SET status = 'disabled' WHERE user_id = $1",
    [bob.id],
  );
  await assert.rejects(write(bob), { code: "NOT_FOUND" });
});

test("only a member can own a key in an organization", async () => {
  const id = await api.createOrganization(alice);
  await assert.rejects(
    api.database.asApp(
      { "app.tenant_id": id, "app.user_id": bob.id },
      (client) =>
        client.query(
          `INSERT INTO idempotency_keys
             (tenant_id, user_id, operation, key, request_hash, expires_at)
           VALUES ($1, $2, 'testWrite', 'k', 'h', now() + interval '1 hour')`,
          [id, bob.id],
        ),
    ),
    { code: "23503" },
  );
});
