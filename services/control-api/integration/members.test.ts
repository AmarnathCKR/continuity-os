import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Role } from "../src/database-schema.ts";
import { createTestApi, type TestApi, type User } from "./api.ts";

let api: TestApi;
let counter = 0;
before(async () => {
  api = await createTestApi();
});
after(() => api?.close());

/** A fresh organization with an owner and one member per given role. */
async function setUp(...roles: Role[]) {
  const owner = await api.createUser(`owner-${++counter}`);
  const id = await api.createOrganization(owner);
  const users: User[] = [];
  for (const role of roles) {
    const user = await api.createUser(`${role}-${++counter}`);
    await api.addMember(id, user, role);
    users.push(user);
  }
  const memberId = async (user: User) => {
    const [row] = await api.sql<{ id: string }>(
      "SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2",
      [id, user.id],
    );
    return row?.id ?? "";
  };
  const update = async (caller: User, target: User, change: object) =>
    api.send(
      caller,
      "PATCH",
      `/organizations/${id}/members/${await memberId(target)}`,
      change,
    );
  const ownerCount = async () => {
    const [row] = await api.sql<{ n: number }>(
      "SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND role = 'owner' AND status = 'active'",
      [id],
    );
    return row?.n;
  };
  return { id, owner, users, memberId, update, ownerCount };
}

test("an admin cannot make, change or disable an owner", async () => {
  const { owner, users, update } = await setUp("admin", "viewer");
  const [admin, viewer] = users as [User, User];
  for (const [target, change] of [
    [viewer, { role: "owner" }],
    [admin, { role: "owner" }],
    [owner, { role: "viewer" }],
    [owner, { status: "disabled" }],
  ] as const) {
    const { status, body } = await update(admin, target, change);
    assert.equal(status, 403, JSON.stringify(change));
    assert.equal(body.error.code, "FORBIDDEN");
  }
  // Everything else is allowed, including demoting another admin or themselves.
  assert.equal((await update(admin, viewer, { role: "engineer" })).status, 200);
  assert.equal((await update(admin, admin, { role: "viewer" })).status, 200);
});

test("an owner can promote another owner, and the last owner cannot step down", async () => {
  const { owner, users, update, ownerCount } = await setUp("viewer");
  const [second] = users as [User];
  for (const change of [{ role: "admin" }, { status: "disabled" }]) {
    const { status, body } = await update(owner, owner, change);
    assert.equal(status, 409);
    assert.equal(body.error.code, "LAST_OWNER");
  }
  assert.equal((await update(owner, second, { role: "owner" })).status, 200);
  const stepDown = await update(owner, owner, { role: "admin" });
  assert.equal(stepDown.status, 200);
  assert.equal(stepDown.body.role, "admin");
  assert.equal(await ownerCount(), 1);
});

test("race: two owners demoting each other leaves one owner", async () => {
  for (let round = 0; round < 5; round += 1) {
    const { owner, users, update, ownerCount } = await setUp("owner");
    const [other] = users as [User];
    const results = await Promise.all([
      update(owner, other, { role: "viewer" }),
      update(other, owner, { role: "viewer" }),
    ]);
    // The second sees that it is no longer an owner, so it cannot manage members.
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 403]);
    assert.equal(await ownerCount(), 1);
  }
});

test("race: two owners stepping down at once leaves one owner", async () => {
  const { owner, users, update, ownerCount } = await setUp("owner");
  const [other] = users as [User];
  const results = await Promise.all([
    update(owner, owner, { status: "disabled" }),
    update(other, other, { status: "disabled" }),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(await ownerCount(), 1);
});

test("a change is audited by field name, and a repeated one adds nothing", async () => {
  const { id, owner, users, update, memberId } = await setUp("viewer");
  const [viewer] = users as [User];
  const changed = await update(owner, viewer, {
    role: "engineer",
    status: "disabled",
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(
    { role: changed.body.role, status: changed.body.status },
    { role: "engineer", status: "disabled" },
  );
  await update(owner, viewer, { role: "engineer" });
  const events = await api.sql<{ action: string; metadata: unknown }>(
    "SELECT action, metadata FROM audit_events WHERE tenant_id = $1 AND resource_id = $2",
    [id, await memberId(viewer)],
  );
  assert.deepEqual(events, [
    {
      action: "member.updated",
      metadata: { changedFields: ["role", "status"] },
    },
  ]);
});

test("a disabled member loses access at once and can be enabled again", async () => {
  const { id, owner, users, update } = await setUp("admin");
  const [admin] = users as [User];
  await update(owner, admin, { status: "disabled" });
  assert.equal(
    (await api.send(admin, "GET", `/organizations/${id}`)).status,
    404,
  );
  await update(owner, admin, { status: "active" });
  assert.equal(
    (await api.send(admin, "GET", `/organizations/${id}`)).status,
    200,
  );
});

test("losing the right to manage members revokes the invitations a member sent", async () => {
  const { id, owner, users, update } = await setUp("admin");
  const [admin] = users as [User];
  const sent = await api.send(
    admin,
    "POST",
    `/organizations/${id}/members/invitations`,
    {
      email: "friend@example.test",
      role: "viewer",
    },
  );
  const byOwner = await api.send(
    owner,
    "POST",
    `/organizations/${id}/members/invitations`,
    {
      email: "other@example.test",
      role: "viewer",
    },
  );
  await update(owner, admin, { role: "viewer" });
  const statuses = await api.sql<{ id: string; status: string }>(
    "SELECT id, status FROM invitations WHERE tenant_id = $1 ORDER BY id",
    [id],
  );
  assert.deepEqual(statuses, [
    { id: sent.body.invitation.id, status: "revoked" },
    { id: byOwner.body.invitation.id, status: "pending" },
  ]);
});

test("invalid changes are rejected", async () => {
  const { id, owner, users, update } = await setUp("viewer");
  const [viewer] = users as [User];
  for (const change of [
    {},
    { role: "superuser" },
    { status: "removed" },
    { userId: owner.id },
  ]) {
    assert.equal(
      (await update(owner, viewer, change)).status,
      400,
      JSON.stringify(change),
    );
  }
  const missing = await api.send(
    owner,
    "PATCH",
    `/organizations/${id}/members/0193d5f0-1111-7abc-8def-0123456789ab`,
    { role: "viewer" },
  );
  assert.equal(missing.status, 404);
});

test("members are listed in joining order, paged and filtered by role", async () => {
  const { id, owner, users } = await setUp("viewer", "admin", "viewer");
  const viewer = users[0] as User;
  const all: string[] = [];
  let cursor: string | null = null;
  do {
    const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
    const { body } = await api.send(
      viewer,
      "GET",
      `/organizations/${id}/members?limit=3${query}`,
    );
    all.push(...body.items.map((item: { userId: string }) => item.userId));
    cursor = body.nextCursor;
  } while (cursor);
  assert.deepEqual(all, [owner.id, ...users.map((user) => user.id)]);

  const viewers = await api.send(
    viewer,
    "GET",
    `/organizations/${id}/members?role=viewer`,
  );
  assert.deepEqual(
    viewers.body.items.map((item: { role: string }) => item.role),
    ["viewer", "viewer"],
  );
  const first = await api.send(
    viewer,
    "GET",
    `/organizations/${id}/members?limit=1`,
  );
  const filtered = await api.send(
    viewer,
    "GET",
    `/organizations/${id}/members?role=viewer&cursor=${encodeURIComponent(first.body.nextCursor)}`,
  );
  assert.equal(filtered.body.error.code, "INVALID_CURSOR");
});

test("race: a member demoted during their own change cannot finish it", async () => {
  const { id, owner, users, update } = await setUp("admin", "viewer");
  const [admin, viewer] = users as [User, User];
  const [first, second] = await Promise.all([
    update(admin, viewer, { role: "engineer" }),
    update(owner, admin, { role: "viewer" }),
  ]);
  assert.equal(second.status, 200);
  // Either the change finished before the demotion, or it saw the demotion and was refused.
  const [row] = await api.sql<{ role: string }>(
    "SELECT role FROM memberships WHERE tenant_id = $1 AND user_id = $2",
    [id, viewer.id],
  );
  assert.ok(
    (first.status === 200 && row?.role === "engineer") ||
      (first.status === 403 && row?.role === "viewer"),
  );
});
