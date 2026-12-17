import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Principal } from "../src/auth/token-verifier.ts";
import type { TenantDatabase } from "../src/database.ts";
import { resolveUser } from "../src/modules/users/users.ts";
import { createTestDatabase, query, type TestDatabase } from "./harness.ts";

let database: TestDatabase;
let tenants: TenantDatabase;
before(async () => {
  database = await createTestDatabase();
  tenants = database.open({ DB_POOL_MAX: "10" });
});
after(async () => {
  await tenants?.close();
  await database?.drop();
});

const principal = (overrides: Partial<Principal> = {}): Principal => ({
  issuer: "https://issuer.test",
  subject: "alice",
  verifiedEmail: "alice@example.test",
  displayName: "Alice",
  ...overrides,
});
/** Reads as the superuser, to see every row. */
const stored = (subject: string) =>
  query<{ id: string; email: string | null; updated_at: Date }>(
    database.adminUrl,
    "SELECT id, email, updated_at FROM users WHERE oidc_subject = $1",
    [subject],
  );

test("concurrent first requests create exactly one user", async () => {
  const users = await Promise.all(
    Array.from({ length: 10 }, () =>
      resolveUser(tenants, principal({ subject: "concurrent" })),
    ),
  );
  assert.equal(new Set(users.map((user) => user.id)).size, 1);
  assert.equal((await stored("concurrent")).length, 1);
});

test("a returning user is not rewritten, and profile changes are saved", async () => {
  const first = await resolveUser(tenants, principal());
  const [before] = await stored("alice");
  assert.deepEqual(await resolveUser(tenants, principal()), first);
  assert.deepEqual((await stored("alice"))[0], before);

  const renamed = await resolveUser(
    tenants,
    principal({ displayName: "Alice Smith", verifiedEmail: null }),
  );
  assert.deepEqual(renamed, {
    id: first.id,
    email: null,
    displayName: "Alice Smith",
  });
});

test("the same email or subject never merges two identities", async () => {
  const alice = await resolveUser(tenants, principal());
  const sameEmail = await resolveUser(
    tenants,
    principal({ subject: "mallory" }),
  );
  const otherIssuer = await resolveUser(
    tenants,
    principal({ issuer: "https://other.test" }),
  );
  assert.equal(new Set([alice.id, sameEmail.id, otherIssuer.id]).size, 3);
});

test("a disabled user is refused and cannot re-enable themselves", async () => {
  const subject = "disabled";
  await resolveUser(tenants, principal({ subject }));
  await query(
    database.adminUrl,
    "UPDATE users SET status = 'disabled' WHERE oidc_subject = $1",
    [subject],
  );
  for (const displayName of ["Alice", "New name"]) {
    await assert.rejects(
      resolveUser(tenants, principal({ subject, displayName })),
      { code: "ACCOUNT_DISABLED" },
    );
  }
});

test("an incomplete identity is refused before any query", async () => {
  for (const identity of [
    { issuer: "", subject: "alice" },
    { issuer: "https://issuer.test", subject: "" },
  ]) {
    await assert.rejects(
      tenants.withIdentity(identity, async () => assert.fail("must not run")),
      TypeError,
    );
  }
});
