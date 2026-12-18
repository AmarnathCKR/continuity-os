import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hasPermission, type Permission } from "../src/auth/permissions.ts";
import type { Role } from "../src/database-schema.ts";
import { createTestApi, type TestApi, type User } from "./api.ts";

interface RouteCase {
  readonly permission: Permission;
  readonly body?: object;
}

/**
 * Every route that names an organization. A new one fails the first test until it is added here, which
 * also puts it through the role and cross-tenant tests below.
 */
const ROUTES: Record<string, RouteCase> = {
  "GET /organizations/{organizationId}": { permission: "organization:read" },
  "PATCH /organizations/{organizationId}": {
    permission: "organization:update",
    body: { name: "Renamed" },
  },
};

const ROLES: Role[] = [
  "owner",
  "admin",
  "operator",
  "engineer",
  "viewer",
  "auditor",
];
const MISSING_ORGANIZATION = "0193d5f0-1111-7abc-8def-0123456789ab";

let api: TestApi;
let organizationId: string;
let outsider: User;
const members = {} as Record<Role, User>;

before(async () => {
  api = await createTestApi();
  for (const role of ROLES) members[role] = await api.createUser(role);
  organizationId = await api.createOrganization(members.owner, "Target");
  for (const role of ROLES.slice(1))
    await api.addMember(organizationId, members[role], role);
  // Has full rights, but in a different organization.
  outsider = await api.createUser("outsider");
  await api.createOrganization(outsider, "Other");
});
after(() => api?.close());

const call = (user: User | string, route: string, organization: string) => {
  const [method = "", path = ""] = route.split(" ");
  return api.send(
    user,
    method,
    path.replace("{organizationId}", organization),
    ROUTES[route]?.body,
  );
};

test("every organization route is listed here", () => {
  const documented = Object.entries(api.app.swagger().paths ?? {})
    .filter(([path]) => path.includes("{organizationId}"))
    .flatMap(([path, operations]) =>
      Object.keys(operations as object).map(
        (method) => `${method.toUpperCase()} ${path.replace("/api/v1", "")}`,
      ),
    );
  assert.deepEqual(documented.sort(), Object.keys(ROUTES).sort());
});

for (const [route, { permission }] of Object.entries(ROUTES)) {
  test(`${route}: each role gets exactly its permissions`, async () => {
    for (const role of ROLES) {
      const { status, body } = await call(members[role], route, organizationId);
      if (hasPermission(role, permission)) {
        assert.ok(status < 300, `${role}: ${status}`);
      } else {
        assert.equal(status, 403, role);
        assert.equal(body.error.code, "FORBIDDEN");
      }
    }
  });

  test(`${route}: an outsider cannot tell that the organization exists`, async () => {
    const before = await snapshot();
    const real = await call(outsider, route, organizationId);
    const missing = await call(outsider, route, MISSING_ORGANIZATION);
    assert.equal(real.status, 404);
    delete real.body.error.requestId;
    delete missing.body.error.requestId;
    assert.deepEqual(real.body, missing.body);
    assert.equal(missing.status, 404);
    assert.deepEqual(await snapshot(), before);
  });

  test(`${route}: a disabled member is an outsider`, async () => {
    const former = await api.createUser(`former-${route.length}`);
    await api.addMember(organizationId, former, "owner");
    await api.sql(
      "UPDATE memberships SET status = 'disabled' WHERE user_id = $1",
      [former.id],
    );
    assert.equal((await call(former, route, organizationId)).status, 404);
  });

  test(`${route}: an invalid token is refused`, async () => {
    assert.equal((await call("invalid", route, organizationId)).status, 401);
  });
}

test("refused attempts are logged with who and which organization", async () => {
  await call(outsider, "GET /organizations/{organizationId}", organizationId);
  const line = api.logs().findLast((entry) => entry.http_status === 404);
  assert.equal(line?.user_id, outsider.id);
  assert.equal(line?.tenant_id, organizationId);
  assert.equal(line?.error_code, "NOT_FOUND");
});

/** Everything in the organization, to prove that nothing changed. */
async function snapshot() {
  const [row] = await api.sql<{ data: unknown }>(
    `SELECT json_build_array(
      (SELECT json_agg(o) FROM organizations o WHERE id = $1),
      (SELECT json_agg(m ORDER BY m.id) FROM memberships m WHERE tenant_id = $1),
      (SELECT count(*) FROM audit_events WHERE tenant_id = $1)
    ) AS data`,
    [organizationId],
  );
  return row?.data;
}
