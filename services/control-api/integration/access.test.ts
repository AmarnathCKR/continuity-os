import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { parseContract } from "@continuityos/contract-schema";
import { hasPermission, type Permission } from "../src/auth/permissions.ts";
import type { Role } from "../src/database-schema.ts";
import { createTestApi, type TestApi, type User } from "./api.ts";

interface RouteCase {
  readonly permission: Permission;
  /** A new body for every call, so that repeated calls do not conflict. Receives the IDs below. */
  readonly body?: (ids: Record<string, string>) => object;
  /** IDs for the other path parameters or the body. Created fresh for every call. */
  readonly params?: (organizationId: string) => Promise<Record<string, string>>;
  /**
   * The answer when those IDs belong to another organization: 404, unless they are names in the body,
   * which are simply unknown there, as names that exist nowhere.
   */
  readonly foreignStatus?: number;
}

let sequence = 0;

/**
 * Every route that names an organization. A new one fails the first test until it is added here, which
 * also puts it through the role and cross-tenant tests below.
 */
const ROUTES: Record<string, RouteCase> = {
  "GET /organizations/{organizationId}": { permission: "organization:read" },
  "PATCH /organizations/{organizationId}": {
    permission: "organization:update",
    body: () => ({ name: "Renamed" }),
  },
  "GET /organizations/{organizationId}/members": { permission: "members:read" },
  "PATCH /organizations/{organizationId}/members/{memberId}": {
    permission: "members:manage",
    // Sets the role it already has, so every allowed call succeeds without changing anything.
    body: () => ({ role: "viewer" }),
    params: async (id) => ({
      memberId: await membershipOf(id, members.viewer),
    }),
  },
  "GET /organizations/{organizationId}/members/invitations": {
    permission: "members:manage",
  },
  "POST /organizations/{organizationId}/members/invitations": {
    permission: "members:manage",
    body: () => ({
      email: `invitee-${++sequence}@example.test`,
      role: "viewer",
    }),
  },
  "POST /organizations/{organizationId}/members/invitations/{invitationId}/revoke":
    {
      permission: "members:manage",
      params: async (id) => ({ invitationId: await pendingInvitation(id) }),
    },
  "GET /organizations/{organizationId}/projects": {
    permission: "registry:read",
  },
  "POST /organizations/{organizationId}/projects": {
    permission: "registry:write",
    body: () => ({ name: "Project", slug: `project-${++sequence}` }),
  },
  "GET /organizations/{organizationId}/projects/{projectId}": {
    permission: "registry:read",
    params: async (id) => ({ projectId: await newProject(id) }),
  },
  "PATCH /organizations/{organizationId}/projects/{projectId}": {
    permission: "registry:write",
    body: () => ({ name: "Renamed project" }),
    params: async (id) => ({ projectId: await newProject(id) }),
  },
  "GET /organizations/{organizationId}/systems": {
    permission: "registry:read",
  },
  "POST /organizations/{organizationId}/systems": {
    permission: "registry:write",
    // The parent project is in the body, so the cross-tenant test below also covers it.
    body: ({ projectId }) => ({
      projectId,
      name: "System",
      slug: `system-${++sequence}`,
    }),
    params: async (id) => ({ projectId: await newProject(id) }),
  },
  "GET /organizations/{organizationId}/systems/{systemId}": {
    permission: "registry:read",
    params: async (id) => ({ systemId: await newSystem(id) }),
  },
  "PATCH /organizations/{organizationId}/systems/{systemId}": {
    permission: "registry:write",
    body: () => ({ name: "Renamed system" }),
    params: async (id) => ({ systemId: await newSystem(id) }),
  },
  "GET /organizations/{organizationId}/environments": {
    permission: "registry:read",
  },
  "POST /organizations/{organizationId}/environments": {
    permission: "registry:write",
    body: ({ systemId }) => ({
      systemId,
      name: `environment-${++sequence}`,
      kind: "sandbox",
    }),
    params: async (id) => ({ systemId: await newSystem(id) }),
  },
  "GET /organizations/{organizationId}/services": {
    permission: "registry:read",
  },
  "POST /organizations/{organizationId}/services": {
    permission: "registry:write",
    // Both the system and the environment come from the same organization as the call's IDs.
    body: ({ systemId, environmentId }) => ({
      systemId,
      name: `service-${++sequence}`,
      environmentIds: [environmentId],
    }),
    params: async (id) => {
      const systemId = await newSystem(id);
      return {
        systemId,
        environmentId: await newEnvironment(id, systemId),
      };
    },
  },
  "GET /organizations/{organizationId}/agent-credentials": {
    permission: "credentials:manage",
  },
  "POST /organizations/{organizationId}/agent-credentials": {
    permission: "credentials:manage",
    // A fresh environment each time, so repeated calls stay under the per-environment limit.
    body: ({ environmentId }) => ({ name: "Producer", environmentId }),
    params: async (id) => ({
      environmentId: await newEnvironment(id, await newSystem(id)),
    }),
  },
  "POST /organizations/{organizationId}/agent-credentials/{credentialId}/revoke":
    {
      permission: "credentials:manage",
      params: async (id) => ({ credentialId: await newCredential(id) }),
    },
  "GET /organizations/{organizationId}/events": { permission: "events:read" },
  "GET /organizations/{organizationId}/events/{recordId}": {
    permission: "events:read",
    params: async (id) => ({ recordId: await newEvent(id) }),
  },
  "GET /organizations/{organizationId}/correlations": {
    permission: "events:read",
  },
  "GET /organizations/{organizationId}/contracts": {
    permission: "contracts:read",
  },
  "POST /organizations/{organizationId}/contracts": {
    permission: "contracts:write",
    body: (target) => ({ source: contractSource({ ...target, version: "1" }) }),
    params: (id) => newTarget(id),
    foreignStatus: 422,
  },
  "POST /organizations/{organizationId}/contracts/validate": {
    permission: "contracts:write",
    body: () => ({ source: "kind: BusinessContinuityContract\n" }),
  },
  "GET /organizations/{organizationId}/contracts/{contractId}": {
    permission: "contracts:read",
    params: (id) => newContract(id),
  },
  "GET /organizations/{organizationId}/contracts/{contractId}/versions": {
    permission: "contracts:read",
    params: (id) => newContract(id),
  },
  "GET /organizations/{organizationId}/contracts/{contractId}/versions/{version}":
    {
      permission: "contracts:read",
      params: (id) => newContract(id),
    },
  "PUT /organizations/{organizationId}/contracts/{contractId}/versions/{version}":
    {
      permission: "contracts:write",
      // Saves the draft over itself, at the revision it has.
      body: ({ source }) => ({ source, revision: 1 }),
      params: (id) => newContract(id),
    },
  "POST /organizations/{organizationId}/contracts/{contractId}/publish": {
    permission: "contracts:publish",
    body: ({ checksum }) => ({ version: 1, revision: 1, checksum }),
    params: (id) => newContract(id),
  },
};

/** A minimal valid contract document for a target's slugs and names. */
function contractSource(target: Record<string, string>): string {
  return `apiVersion: continuityos.io/v1alpha1
kind: BusinessContinuityContract
metadata:
  name: ${target.name}
  version: ${target.version}
  owner: platform
spec:
  target:
    project: ${target.project}
    system: ${target.system}
    environment: ${target.environment}
    process: checkout
  eventSources:
    - type: com.example.order.created
  correlation:
    primaryKey: correlationid
    aggregateKey: data.orderId
  invariants:
    - id: once
      severity: high
      evaluation:
        type: aggregate_count
        eventType: com.example.order.created
        operator: less_than_or_equal
        threshold: 1
        window: 1h
  recovery:
    mode: disabled
    requireHumanApproval: true
`;
}

/** A project, system and sandbox environment, named for a contract document. */
async function newTarget(organization: string) {
  const n = ++sequence;
  const [row] = await api.sql<{
    projectId: string;
    systemId: string;
    environmentId: string;
  }>(
    `WITH p AS (
       INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'Project', $2) RETURNING id
     ), s AS (
       INSERT INTO systems (tenant_id, project_id, name, slug)
       SELECT $1, p.id, 'System', $3 FROM p RETURNING id, project_id
     ), e AS (
       INSERT INTO environments (tenant_id, system_id, name, kind)
       SELECT $1, s.id, $4, 'sandbox' FROM s RETURNING id
     )
     SELECT s.project_id AS "projectId", s.id AS "systemId", e.id AS "environmentId" FROM s, e`,
    [organization, `contract-project-${n}`, `contract-system-${n}`, `env-${n}`],
  );
  assert.ok(row);
  return {
    ...row,
    project: `contract-project-${n}`,
    system: `contract-system-${n}`,
    environment: `env-${n}`,
    name: `contract-${n}`,
  };
}

/** A contract with a valid draft of version 1 at revision 1, written as the superuser. */
async function newContract(organization: string) {
  const target = await newTarget(organization);
  const source = contractSource({ ...target, version: "1" });
  const parsed = parseContract(source);
  assert.ok(parsed.ok);
  const [row] = await api.sql<{ id: string }>(
    `WITH c AS (
       INSERT INTO contracts (tenant_id, project_id, system_id, environment_id, name, process,
         created_by)
       SELECT $1, $2, $3, $4, $5, 'checkout', user_id
       FROM memberships WHERE tenant_id = $1 AND role = 'owner' LIMIT 1
       RETURNING id, created_by
     )
     INSERT INTO contract_versions (tenant_id, contract_id, version, source, document, checksum,
       created_by, updated_by)
     SELECT $1, c.id, 1, $6, $7, $8, c.created_by, c.created_by FROM c
     RETURNING contract_id AS id`,
    [
      organization,
      target.projectId,
      target.systemId,
      target.environmentId,
      target.name,
      source,
      JSON.stringify(parsed.normalized),
      parsed.checksum,
    ],
  );
  return {
    contractId: row?.id ?? "",
    version: "1",
    source,
    checksum: parsed.checksum,
  };
}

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

async function call(
  user: User | string,
  route: string,
  organization: string,
  params?: Record<string, string>,
) {
  const [method = "", template = ""] = route.split(" ");
  const routeCase = ROUTES[route];
  const values = {
    organizationId: organization,
    ...(params ?? (await routeCase?.params?.(organizationId))),
  };
  const path = template.replaceAll(
    /\{(\w+)\}/g,
    (_match, name: string) => values[name as keyof typeof values] ?? "",
  );
  return api.send(user, method, path, routeCase?.body?.(values));
}

async function membershipOf(organization: string, user: User): Promise<string> {
  const [row] = await api.sql<{ id: string }>(
    "SELECT id FROM memberships WHERE tenant_id = $1 AND user_id = $2",
    [organization, user.id],
  );
  return row?.id ?? "";
}

async function pendingInvitation(organization: string): Promise<string> {
  const [row] = await api.sql<{ id: string }>(
    `INSERT INTO invitations (tenant_id, email, role, token_hash, invited_by, expires_at)
     SELECT $1, $2, 'viewer', $2, user_id, now() + interval '1 hour'
     FROM memberships WHERE tenant_id = $1 AND role = 'owner' LIMIT 1
     RETURNING id`,
    [organization, `pending-${++sequence}@example.test`],
  );
  return row?.id ?? "";
}

async function newProject(organization: string): Promise<string> {
  const [row] = await api.sql<{ id: string }>(
    "INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'Project', $2) RETURNING id",
    [organization, `seeded-project-${++sequence}`],
  );
  return row?.id ?? "";
}

async function newSystem(organization: string): Promise<string> {
  const [row] = await api.sql<{ id: string }>(
    `INSERT INTO systems (tenant_id, project_id, name, slug)
     VALUES ($1, $2, 'System', $3) RETURNING id`,
    [
      organization,
      await newProject(organization),
      `seeded-system-${++sequence}`,
    ],
  );
  return row?.id ?? "";
}

async function newEnvironment(
  organization: string,
  systemId: string,
): Promise<string> {
  const [row] = await api.sql<{ id: string }>(
    `INSERT INTO environments (tenant_id, system_id, name, kind)
     VALUES ($1, $2, $3, 'sandbox') RETURNING id`,
    [organization, systemId, `seeded-environment-${++sequence}`],
  );
  return row?.id ?? "";
}

/** Inserted as the superuser with a random hash: no token exists for it. */
async function newCredential(organization: string): Promise<string> {
  const environmentId = await newEnvironment(
    organization,
    await newSystem(organization),
  );
  const [row] = await api.sql<{ id: string }>(
    `INSERT INTO agent_credentials
       (tenant_id, environment_id, name, token_hash, expires_at, created_by)
     SELECT $1, $2, 'Seeded', encode(sha256(gen_random_uuid()::text::bytea), 'hex'),
       now() + interval '1 day', user_id
     FROM memberships WHERE tenant_id = $1 AND role = 'owner' LIMIT 1
     RETURNING id`,
    [organization, environmentId],
  );
  return row?.id ?? "";
}

async function newEvent(organization: string): Promise<string> {
  const credentialId = await newCredential(organization);
  const [row] = await api.sql<{ id: string }>(
    `INSERT INTO event_inbox (tenant_id, project_id, system_id, environment_id, credential_id, event_id,
       source, type, event_time, received_at, clock_skew, correlation_id, content_hash, envelope, data)
     SELECT c.tenant_id, s.project_id, s.id, e.id, c.id, c.id::text, '/s', 't.created', now(), now(), false,
       'c-1', repeat('0', 64), jsonb_build_object('specversion', '1.0', 'id', c.id, 'source', '/s',
         'type', 't.created', 'time', '2026-12-22T10:00:00Z', 'correlationid', 'c-1',
         'tenantid', c.tenant_id, 'projectid', s.project_id, 'systemid', s.id, 'environmentid', e.id), '{}'
     FROM agent_credentials c
     JOIN environments e ON e.id = c.environment_id JOIN systems s ON s.id = e.system_id
     WHERE c.id = $1
     RETURNING id`,
    [credentialId],
  );
  return row?.id ?? "";
}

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
    const params = await ROUTES[route]?.params?.(organizationId);
    const before = await snapshot();
    const real = await call(outsider, route, organizationId, params);
    const missing = await call(outsider, route, MISSING_ORGANIZATION, params);
    assert.equal(real.status, 404);
    delete real.body.error.requestId;
    delete missing.body.error.requestId;
    assert.deepEqual(real.body, missing.body);
    assert.equal(missing.status, 404);
    assert.deepEqual(await snapshot(), before);
  });

  test(`${route}: a disabled member is an outsider`, async () => {
    const former = await api.createUser(`former-${++sequence}`);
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

for (const [route, { params, foreignStatus = 404 }] of Object.entries(ROUTES)) {
  if (!params) continue;
  test(`${route}: an ID from another organization is not found`, async () => {
    const owner = await api.createUser(`owner-of-other-${++sequence}`);
    const other = await api.createOrganization(owner, "Elsewhere");
    await api.addMember(other, members.viewer, "viewer");
    const foreign = await params(other);
    const before = await snapshot();
    // The caller manages the target organization, but the ID belongs to another one.
    const { status } = await call(
      members.owner,
      route,
      organizationId,
      foreign,
    );
    assert.equal(status, foreignStatus);
    assert.deepEqual(await snapshot(), before);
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
      (SELECT count(*) FROM audit_events WHERE tenant_id = $1),
      (SELECT json_agg(i ORDER BY i.id) FROM invitations i WHERE tenant_id = $1),
      (SELECT json_agg(p ORDER BY p.id) FROM projects p WHERE tenant_id = $1),
      (SELECT json_agg(s ORDER BY s.id) FROM systems s WHERE tenant_id = $1),
      (SELECT json_agg(e ORDER BY e.id) FROM environments e WHERE tenant_id = $1),
      (SELECT json_agg(v ORDER BY v.id) FROM services v WHERE tenant_id = $1),
      (SELECT count(*) FROM service_environments WHERE tenant_id = $1),
      (SELECT json_agg(c ORDER BY c.id) FROM agent_credentials c WHERE tenant_id = $1),
      (SELECT json_agg(e ORDER BY e.id) FROM event_inbox e WHERE tenant_id = $1),
      (SELECT json_agg(c ORDER BY c.id) FROM contracts c WHERE tenant_id = $1),
      (SELECT json_agg(v ORDER BY v.id) FROM contract_versions v WHERE tenant_id = $1)
    ) AS data`,
    [organizationId],
  );
  return row?.data;
}
