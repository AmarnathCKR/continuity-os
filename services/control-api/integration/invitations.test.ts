import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { createTestApi, type TestApi, type User } from "./api.ts";

let api: TestApi;
let owner: User;
let organizationId: string;
let counter = 0;
before(async () => {
  api = await createTestApi();
  owner = await api.createUser("owner");
  organizationId = await api.createOrganization(owner, "Inviting");
});
after(() => api?.close());

const invitations = () =>
  `/organizations/${organizationId}/members/invitations`;
const invite = (email: string, role = "viewer", key?: string) =>
  api.send(
    owner,
    "POST",
    invitations(),
    { email, role },
    key ? { "idempotency-key": key } : {},
  );
const accept = (user: User | string, token: string) =>
  api.send(user, "POST", "/invitations/accept", { token });

/** A new user, and a pending invitation for their email. */
async function invited(role = "viewer") {
  const name = `invitee-${++counter}`;
  const user = await api.createUser(name);
  const { body } = await invite(`${name}@example.test`, role);
  return {
    user,
    name,
    token: body.token as string,
    invitation: body.invitation,
  };
}

test("an invitation returns its token once and stores only a hash", async () => {
  const created = await invite(
    "Mixed.Case@Example.TEST",
    "engineer",
    "invite-once",
  );
  assert.equal(created.status, 201);
  assert.match(created.body.token, /^[\w-]{43}$/);
  assert.equal(created.body.invitation.email, "mixed.case@example.test");
  assert.equal(created.body.invitation.status, "pending");
  assert.equal(created.body.invitation.invitedBy, owner.id);

  const replay = await invite(
    "Mixed.Case@Example.TEST",
    "engineer",
    "invite-once",
  );
  assert.equal(replay.status, 201);
  assert.equal(replay.replayed, true);
  assert.equal(replay.body.token, undefined);
  assert.deepEqual(replay.body.invitation, created.body.invitation);

  const [stored] = await api.sql<{ data: string }>(
    `SELECT (SELECT row_to_json(i)::text FROM invitations i WHERE id = $1)
       || (SELECT coalesce(json_agg(k)::text, '') FROM idempotency_keys k)
       || (SELECT coalesce(json_agg(a)::text, '') FROM audit_events a) AS data`,
    [created.body.invitation.id],
  );
  assert.ok(!stored?.data.includes(created.body.token), "token stored");
  assert.ok(!api.rawLogs().includes(created.body.token), "token logged");
});

test("an invitation is refused for owners, members and pending invitees", async () => {
  assert.equal((await invite("new-owner@example.test", "owner")).status, 400);
  const member = await invite("owner@example.test");
  assert.equal(member.status, 409);
  assert.equal(member.body.error.code, "ALREADY_MEMBER");
  await invite("twice@example.test");
  const again = await invite("TWICE@example.test");
  assert.equal(again.body.error.code, "ALREADY_INVITED");
});

test("an expired invitation can be replaced", async () => {
  const first = await invite("late@example.test");
  await api.sql("UPDATE invitations SET expires_at = now() WHERE id = $1", [
    first.body.invitation.id,
  ]);
  const second = await invite("late@example.test");
  assert.equal(second.status, 201);
  const { body } = await api.send(owner, "GET", invitations());
  const statuses = Object.fromEntries(
    body.items.map((item: { id: string; status: string }) => [
      item.id,
      item.status,
    ]),
  );
  assert.equal(statuses[first.body.invitation.id], "expired");
  assert.equal(statuses[second.body.invitation.id], "pending");
});

test("the database's clock alone decides whether an invitation has expired", async (t) => {
  const minutes = 60_000;
  for (const [name, difference] of [
    ["behind", -10 * minutes],
    ["ahead", 10 * minutes],
  ] as const) {
    const [over, valid] = [await invited(), await invited()];
    await api.sql("UPDATE invitations SET expires_at = now() WHERE id = $1", [
      over.invitation.id,
    ]);
    await api.sql(
      "UPDATE invitations SET expires_at = now() + interval '5 minutes' WHERE id = $1",
      [valid.invitation.id],
    );
    // Only this process's clock changes, as when it and the database's drift apart.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + difference });
    try {
      const { body } = await api.send(owner, "GET", invitations());
      const shown = (id: string) =>
        body.items.find((item: { id: string }) => item.id === id)?.status;
      assert.equal(shown(over.invitation.id), "expired", name);
      assert.equal(shown(valid.invitation.id), "pending", name);
      assert.equal((await accept(over.user, over.token)).status, 404, name);
      assert.equal((await accept(valid.user, valid.token)).status, 200, name);
    } finally {
      t.mock.timers.reset();
    }
  }
});

test("invitations last the configured time", async () => {
  const { invitation } = await invited();
  const hours =
    (Date.parse(invitation.expiresAt) - Date.parse(invitation.createdAt)) /
    3_600_000;
  assert.ok(Math.abs(hours - 72) < 0.01);
});

test("the invitee joins with the invited role, and it is audited", async () => {
  const { user, token, invitation } = await invited("engineer");
  const joined = await accept(user, token);
  assert.equal(joined.status, 200);
  assert.equal(joined.body.id, organizationId);
  assert.equal(joined.body.role, "engineer");
  const read = await api.send(user, "GET", `/organizations/${organizationId}`);
  assert.equal(read.body.role, "engineer");

  const audited = () =>
    api.sql(
      "SELECT id FROM audit_events WHERE tenant_id = $1 AND action = 'invitation.accepted' AND actor_id = $2",
      [organizationId, user.id],
    );
  assert.equal((await audited()).length, 1);
  const [stored] = await api.sql<{ status: string; accepted_by: string }>(
    "SELECT status, accepted_by FROM invitations WHERE id = $1",
    [invitation.id],
  );
  assert.deepEqual(stored, { status: "accepted", accepted_by: user.id });

  // Repeating it returns the same result instead of an error.
  const again = await accept(user, token);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, joined.body);
  assert.equal((await audited()).length, 1);
});

test("every unusable invitation gets the same answer", async () => {
  const stranger = await api.createUser("stranger");
  const used = await invited();
  await accept(used.user, used.token);
  const revoked = await invited();
  await api.send(
    owner,
    "POST",
    `${invitations()}/${revoked.invitation.id}/revoke`,
  );
  const expired = await invited();
  await api.sql("UPDATE invitations SET expires_at = now() WHERE id = $1", [
    expired.invitation.id,
  ]);
  const unverified = await invited();
  // Same name, so the same email, but the identity provider has not verified it.
  const unverifiedUser = await api.createUser(`unverified-${unverified.name}`);

  const attempts: [string, User | string, string][] = [
    ["unknown token", stranger, "x".repeat(43)],
    ["someone else's invitation", stranger, (await invited()).token],
    ["already used by another user", stranger, used.token],
    ["revoked", revoked.user, revoked.token],
    ["expired", expired.user, expired.token],
    ["unverified email", unverifiedUser, unverified.token],
  ];
  const bodies = new Set<string>();
  for (const [name, user, token] of attempts) {
    const { status, body } = await accept(user, token);
    assert.equal(status, 404, name);
    assert.equal(body.error.code, "INVITATION_INVALID", name);
    delete body.error.requestId;
    bodies.add(JSON.stringify(body));
  }
  assert.equal(bodies.size, 1);
  // Support can see the reason in the log.
  const reasons = api
    .logs()
    .map((line) => line.cause_code)
    .filter(Boolean);
  for (const reason of ["UNKNOWN", "EMAIL_MISMATCH", "REVOKED", "EXPIRED"])
    assert.ok(reasons.includes(`INVITATION_${reason}`), reason);
  assert.equal((await accept(stranger, "too-short")).status, 400);
});

test("an invitation never changes an existing membership", async () => {
  const { user, token } = await invited("viewer");
  await accept(user, token);
  const [membership] = await api.sql<{ id: string }>(
    "SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2",
    [organizationId, user.id],
  );
  await api.send(
    owner,
    "PATCH",
    `/organizations/${organizationId}/members/${membership?.id}`,
    { status: "disabled" },
  );
  // The API refuses to invite a member, so this second invitation is inserted directly.
  const second = randomBytes(32).toString("base64url");
  await api.sql(
    `INSERT INTO invitations (tenant_id, email, role, token_hash, invited_by, expires_at)
     VALUES ($1, $2, 'admin', $3, $4, now() + interval '1 hour')`,
    [
      organizationId,
      `${user.name}@example.test`,
      createHash("sha256").update(second).digest("hex"),
      owner.id,
    ],
  );
  const refused = await accept(user, second);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "ALREADY_MEMBER");
  const [after] = await api.sql<{ role: string; status: string }>(
    "SELECT role, status FROM memberships WHERE id = $1",
    [membership?.id],
  );
  assert.deepEqual(after, { role: "viewer", status: "disabled" });
});

test("race: one invitation accepted twice at once creates one membership", async () => {
  const { user, token } = await invited();
  const results = await Promise.all([accept(user, token), accept(user, token)]);
  assert.deepEqual(
    results.map((result) => result.status),
    [200, 200],
  );
  const [row] = await api.sql<{ n: number }>(
    "SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND user_id = $2",
    [organizationId, user.id],
  );
  assert.equal(row?.n, 1);
});

test("race: an invitation revoked during acceptance is either accepted or refused", async () => {
  for (let round = 0; round < 5; round += 1) {
    const { user, token, invitation } = await invited();
    const [accepted, revoked] = await Promise.all([
      accept(user, token),
      api.send(owner, "POST", `${invitations()}/${invitation.id}/revoke`),
    ]);
    const [stored] = await api.sql<{ status: string }>(
      "SELECT status FROM invitations WHERE id = $1",
      [invitation.id],
    );
    if (accepted.status === 200) {
      assert.equal(stored?.status, "accepted");
      assert.equal(revoked.status, 409);
    } else {
      assert.equal(accepted.status, 404);
      assert.equal(stored?.status, "revoked");
    }
  }
});

test("revoking is repeatable, and an accepted invitation cannot be revoked", async () => {
  const pending = await invited();
  const revoke = (id: string) =>
    api.send(owner, "POST", `${invitations()}/${id}/revoke`);
  assert.equal((await revoke(pending.invitation.id)).body.status, "revoked");
  const again = await revoke(pending.invitation.id);
  assert.equal(again.status, 200);
  assert.equal(again.body.status, "revoked");
  const accepted = await invited();
  await accept(accepted.user, accepted.token);
  assert.equal(
    (await revoke(accepted.invitation.id)).body.error.code,
    "INVITATION_ACCEPTED",
  );
});

test("a token reveals only its own invitation, and only before joining", async () => {
  const { token } = await invited();
  const hash = createHash("sha256").update(token).digest("hex");
  const visible = await api.database.asApp(
    { "app.invitation_token_hash": hash },
    async (client) =>
      (await client.query("SELECT email FROM invitations")).rows,
  );
  assert.equal(visible.length, 1);
  const withTenant = await api.database.asApp(
    {
      "app.invitation_token_hash": hash,
      "app.tenant_id": "0193d5f0-1111-7abc-8def-0123456789ab",
    },
    async (client) =>
      (await client.query("SELECT email FROM invitations")).rows,
  );
  assert.equal(withTenant.length, 0);
});
