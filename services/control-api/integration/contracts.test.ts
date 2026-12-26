// The Contracts API (ADR-0013, sections 5 to 8): creating, saving drafts, validating and publishing. The
// access test covers every role and other organizations' IDs; these cover the behaviour.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { parseContract } from "@continuityos/contract-schema";
import { createTestApi, type TestApi, type User } from "./api.ts";

let api: TestApi;
let alice: User;
let erin: User;
let counter = 0;

before(async () => {
  // A low contract limit, so that reaching it needs few contracts.
  api = await createTestApi({ TENANT_MAX_ACTIVE_CONTRACTS: "3" });
  alice = await api.createUser("alice");
  erin = await api.createUser("erin");
});
after(() => api?.close());

interface Target {
  org: string;
  project: string;
  system: string;
  environment: string;
}

/** An organization owned by alice, with erin as an engineer, and a sandbox target. */
async function setUp(): Promise<Target> {
  const org = await api.createOrganization(alice);
  await api.addMember(org, erin, "engineer");
  const target = await addTarget(org, "sandbox");
  return { org, ...target };
}

async function addTarget(org: string, kind: string) {
  const n = ++counter;
  const names = {
    project: `shop-${n}`,
    system: `core-${n}`,
    environment: `${kind}-${n}`,
  };
  await api.sql(
    `WITH p AS (
       INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'Shop', $2) RETURNING id
     ), s AS (
       INSERT INTO systems (tenant_id, project_id, name, slug)
       SELECT $1, p.id, 'Core', $3 FROM p RETURNING id
     )
     INSERT INTO environments (tenant_id, system_id, name, kind) SELECT $1, s.id, $4, $5 FROM s`,
    [org, names.project, names.system, names.environment, kind],
  );
  return names;
}

function document(
  target: Omit<Target, "org">,
  changes: {
    name?: string;
    version?: number;
    eventType?: string;
    owner?: string;
  } = {},
): string {
  const type = changes.eventType ?? "com.example.payment.captured";
  return `# A contract for tests
apiVersion: continuityos.io/v1alpha1
kind: BusinessContinuityContract
metadata:
  name: ${changes.name ?? "checkout"}
  version: ${changes.version ?? 1}
  owner: ${changes.owner ?? "platform"}
spec:
  target:
    project: ${target.project}
    system: ${target.system}
    environment: ${target.environment}
    process: checkout
  eventSources:
    - type: ${type}
  correlation:
    primaryKey: correlationid
    aggregateKey: payload.orderId
  invariants:
    - id: payment-at-most-once
      severity: critical
      evaluation:
        type: aggregate_count
        eventType: ${type}
        operator: less_than_or_equal
        threshold: 1
        window: 24h
  recovery:
    mode: proposal_only
    requireHumanApproval: true
`;
}

const checksum = (source: string) => {
  const parsed = parseContract(source);
  assert.ok(parsed.ok);
  return parsed.checksum;
};
const contracts = (org: string) => `/organizations/${org}/contracts`;

async function create(t: Target, source: string, user: User = alice) {
  return api.send(user, "POST", contracts(t.org), { source });
}

async function created(t: Target, source: string): Promise<string> {
  const response = await create(t, source);
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.id;
}

const save = (
  t: Target,
  id: string,
  version: number,
  body: object,
  user: User = alice,
) =>
  api.send(user, "PUT", `${contracts(t.org)}/${id}/versions/${version}`, body);

const publish = (t: Target, id: string, body: object, user: User = alice) =>
  api.send(user, "POST", `${contracts(t.org)}/${id}/publish`, body);

const audit = (org: string) =>
  api.sql<{
    action: string;
    actor_id: string;
    metadata: { references?: Record<string, string> };
  }>(
    "SELECT action, actor_id, metadata FROM audit_events WHERE tenant_id = $1 ORDER BY id",
    [org],
  );

test("creating a contract resolves its target and starts its first draft", async () => {
  const t = await setUp();
  const source = document(t);
  const key = randomUUID();
  const first = await api.send(
    erin,
    "POST",
    contracts(t.org),
    { source },
    {
      "idempotency-key": key,
    },
  );
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.name, "checkout");
  assert.deepEqual(first.body.draft, { version: 1, revision: 1, valid: true });
  assert.deepEqual(first.body.target, {
    project: t.project,
    system: t.system,
    environment: t.environment,
    process: "checkout",
  });
  assert.equal(first.body.published, null);
  const [ids] = await api.sql<{ project_id: string; environment_id: string }>(
    "SELECT project_id, environment_id FROM contracts WHERE id = $1",
    [first.body.id],
  );
  assert.equal(first.body.projectId, ids?.project_id);
  assert.equal(first.body.environmentId, ids?.environment_id);
  // A repeat with the same key returns the same contract and creates nothing.
  const again = await api.send(
    erin,
    "POST",
    contracts(t.org),
    { source },
    {
      "idempotency-key": key,
    },
  );
  assert.equal(again.status, 201);
  assert.ok(again.replayed);
  assert.equal(again.body.id, first.body.id);
  assert.deepEqual(
    (await audit(t.org)).filter((row) => row.action === "contract.created")
      .length,
    1,
  );
  // The stored text is the author's, comments included.
  const version = await api.send(
    erin,
    "GET",
    `${contracts(t.org)}/${first.body.id}/versions/1`,
  );
  assert.equal(version.body.source, source);
  assert.equal(version.body.checksum, checksum(source));
  assert.deepEqual(version.body.problems, []);
});

test("a document that cannot be created is refused with each problem's position", async () => {
  const t = await setUp();
  const staging = await addTarget(t.org, "staging");
  const cases: [
    string,
    string,
    { code: string; path: string; line: number },
  ][] = [
    [
      "not valid",
      document(t).replace("threshold: 1", "threshold: many"),
      {
        code: "WRONG_TYPE",
        path: "/spec/invariants/0/evaluation/threshold",
        line: 26,
      },
    ],
    [
      "unknown project",
      document({ ...t, project: "nowhere" }),
      {
        code: "TARGET_NOT_FOUND",
        path: "/spec/target/project",
        line: 10,
      },
    ],
    [
      "unknown system",
      document({ ...t, system: "nowhere" }),
      {
        code: "TARGET_NOT_FOUND",
        path: "/spec/target/system",
        line: 11,
      },
    ],
    [
      "unknown environment",
      document({ ...t, environment: "nowhere" }),
      {
        code: "TARGET_NOT_FOUND",
        path: "/spec/target/environment",
        line: 12,
      },
    ],
    [
      "staging",
      document(staging),
      {
        code: "TARGET_NOT_ALLOWED",
        path: "/spec/target/environment",
        line: 12,
      },
    ],
    [
      "version 2",
      document(t, { version: 2 }),
      {
        code: "VERSION_MISMATCH",
        path: "/metadata/version",
        line: 6,
      },
    ],
  ];
  for (const [name, source, expected] of cases) {
    const response = await create(t, source);
    assert.equal(response.status, 422, name);
    assert.equal(response.body.error.code, "CONTRACT_VALIDATION_FAILED", name);
    const [detail] = response.body.error.details;
    assert.deepEqual(
      { code: detail.code, path: detail.path, line: detail.line },
      expected,
      name,
    );
    // The column is that of the value: after "key: " at its indentation.
    assert.ok(detail.column > 1, name);
    // The message never repeats the document.
    assert.ok(!JSON.stringify(response.body).includes("nowhere"), name);
  }
  // A target in another organization is as unknown as one that does not exist.
  const other = await setUp();
  const foreign = await create(t, document(other));
  assert.equal(foreign.status, 422);
  assert.equal(foreign.body.error.details[0].code, "TARGET_NOT_FOUND");
  const [{ n }] = (await api.sql<{ n: number }>(
    "SELECT count(*)::int AS n FROM contracts WHERE tenant_id = $1",
    [t.org],
  )) as [{ n: number }];
  assert.equal(n, 0);
});

test("a project has one contract of each name", async () => {
  const t = await setUp();
  await created(t, document(t));
  const second = await create(t, document(t, { owner: "someone-else" }));
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, "CONTRACT_EXISTS");
});

test("saving a draft needs the revision read, and keeps invalid drafts with their problems", async () => {
  const t = await setUp();
  const id = await created(t, document(t));
  const stale = await save(
    t,
    id,
    1,
    { source: document(t), revision: 1 },
    erin,
  );
  assert.equal(stale.status, 200, JSON.stringify(stale.body));
  assert.equal(stale.body.revision, 2);
  for (const body of [
    { source: document(t), revision: 1 },
    { source: document(t) },
  ]) {
    const conflict = await save(t, id, 1, body, erin);
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "REVISION_CONFLICT");
  }
  const broken = await save(
    t,
    id,
    1,
    {
      source: document(t, { name: "renamed" }).replace(
        "window: 24h",
        "window: 2d",
      ),
      revision: 2,
    },
    erin,
  );
  assert.equal(broken.status, 200);
  assert.equal(broken.body.valid, false);
  assert.equal(broken.body.checksum, null);
  assert.deepEqual(
    broken.body.problems.map((p: { code: string; path: string }) => [
      p.code,
      p.path,
    ]),
    [["INVALID_VALUE", "/spec/invariants/0/evaluation/window"]],
  );
  // A valid document whose name or target differs from the contract's is a problem too.
  const moved = await addTarget(t.org, "test");
  const elsewhere = await save(
    t,
    id,
    1,
    {
      source: document({ ...moved }, { name: "renamed" }),
      revision: 3,
    },
    erin,
  );
  assert.deepEqual(
    elsewhere.body.problems.map((p: { code: string; path: string }) => [
      p.code,
      p.path,
    ]),
    [
      ["NAME_CHANGED", "/metadata/name"],
      ["TARGET_CHANGED", "/spec/target/project"],
      ["TARGET_CHANGED", "/spec/target/system"],
      ["TARGET_CHANGED", "/spec/target/environment"],
    ],
  );
  const saves = (await audit(t.org)).filter(
    (row) => row.action === "contract_version.saved",
  );
  assert.deepEqual(
    saves.map((row) => [row.actor_id, row.metadata.references?.revision]),
    [
      [erin.id, "2"],
      [erin.id, "3"],
      [erin.id, "4"],
    ],
  );
});

test("concurrent saves of one revision: one wins, the other must read again", async () => {
  const t = await setUp();
  const id = await created(t, document(t));
  const results = await Promise.all(
    ["first-team", "second-team"].map((owner) =>
      save(t, id, 1, { source: document(t, { owner }), revision: 1 }),
    ),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
});

test("two people starting the next draft at once: one gets it, the other a conflict", async () => {
  const t = await setUp();
  const source = document(t);
  const id = await created(t, source);
  await publish(t, id, { version: 1, revision: 1, checksum: checksum(source) });
  const results = await Promise.all(
    ["first-team", "second-team"].map((owner) =>
      save(t, id, 2, { source: document(t, { version: 2, owner }) }),
    ),
  );
  // The second finds the draft the first created, and must read it first: never a server error.
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
});

test("publishing takes only the reviewed draft, and freezes it", async () => {
  const t = await setUp();
  const id = await created(t, document(t));
  const reviewed = checksum(document(t));
  // erin changes the draft after alice reviewed it, and then changes only its comments.
  await save(
    t,
    id,
    1,
    { source: document(t, { owner: "erin-team" }), revision: 1 },
    erin,
  );
  const unseen = await publish(t, id, {
    version: 1,
    revision: 1,
    checksum: reviewed,
  });
  assert.equal(unseen.status, 409);
  assert.equal(unseen.body.error.code, "CHECKSUM_MISMATCH");
  const current = checksum(document(t, { owner: "erin-team" }));
  await save(
    t,
    id,
    1,
    {
      source: document(t, { owner: "erin-team" }).replace(
        "# A contract for tests",
        "# Approved by the board",
      ),
      revision: 2,
    },
    erin,
  );
  // Same rules, so the same checksum, but text alice never saw.
  const commentsOnly = await publish(t, id, {
    version: 1,
    revision: 2,
    checksum: current,
  });
  assert.equal(commentsOnly.status, 409);
  assert.equal(commentsOnly.body.error.code, "CHECKSUM_MISMATCH");

  const published = await publish(t, id, {
    version: 1,
    revision: 3,
    checksum: current,
    reviewerNote: "Reviewed with the payments team",
  });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.state, "published");
  assert.equal(published.body.publishedBy, alice.id);
  assert.equal(
    Date.parse(published.body.effectiveAt) -
      Date.parse(published.body.publishedAt),
    10_000,
  );
  // Publishing again changes nothing, and is not audited again.
  const again = await publish(t, id, {
    version: 1,
    revision: 3,
    checksum: current,
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.publishedAt, published.body.publishedAt);
  // With anything else, a published version is a conflict; a missing version is not found.
  const other = await publish(t, id, {
    version: 1,
    revision: 3,
    checksum: reviewed,
  });
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, "VERSION_CONFLICT");
  const missing = await publish(t, id, {
    version: 9,
    revision: 1,
    checksum: current,
  });
  assert.equal(missing.status, 404);
  const entries = (await audit(t.org)).filter(
    (row) => row.action === "contract_version.published",
  );
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.metadata.references?.author, erin.id);
  assert.equal(entries[0]?.metadata.references?.checksum, current);
  assert.equal(entries[0]?.metadata.references?.revision, "3");

  // A published version cannot be saved; the next draft is version 2.
  const frozen = await save(t, id, 1, { source: document(t), revision: 3 });
  assert.equal(frozen.status, 409);
  assert.equal(frozen.body.error.code, "VERSION_CONFLICT");
  const skipped = await save(t, id, 3, { source: document(t, { version: 3 }) });
  assert.equal(skipped.status, 409);
  const next = await save(
    t,
    id,
    2,
    { source: document(t, { version: 2 }) },
    erin,
  );
  assert.equal(next.status, 201, JSON.stringify(next.body));
  assert.equal(next.body.valid, true);
  const second = await save(
    t,
    id,
    3,
    { source: document(t, { version: 3 }) },
    erin,
  );
  assert.equal(second.status, 409, "one draft at a time");
  const contract = await api.send(erin, "GET", `${contracts(t.org)}/${id}`);
  assert.equal(contract.body.published.version, 1);
  assert.deepEqual(contract.body.draft, {
    version: 2,
    revision: 1,
    valid: true,
  });
  const versions = await api.send(
    erin,
    "GET",
    `${contracts(t.org)}/${id}/versions`,
  );
  assert.deepEqual(
    versions.body.items.map((v: { version: number; state: string }) => [
      v.version,
      v.state,
    ]),
    [
      [2, "draft"],
      [1, "published"],
    ],
  );
});

test("a draft made invalid after review gives 409, and a reviewed draft whose target changed gives 422", async () => {
  const t = await setUp();
  const id = await created(t, document(t));
  const broken = await save(t, id, 1, {
    source: document(t).replace("threshold: 1", "threshold: -1"),
    revision: 1,
  });
  assert.equal(broken.body.valid, false);
  // The publisher reviewed revision 1; what they never saw is not reported to them as problems.
  const changed = await publish(t, id, {
    version: 1,
    revision: 1,
    checksum: checksum(document(t)),
  });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error.code, "CHECKSUM_MISMATCH");

  const u = await setUp();
  const reviewedId = await created(u, document(u));
  await api.sql(
    "UPDATE environments SET kind = 'staging' WHERE tenant_id = $1 AND name = $2",
    [u.org, u.environment],
  );
  const moved = await publish(u, reviewedId, {
    version: 1,
    revision: 1,
    checksum: checksum(document(u)),
  });
  assert.equal(moved.status, 422);
  assert.equal(moved.body.error.details[0].code, "TARGET_NOT_ALLOWED");
  // Reading the draft says the same: it is not valid as of now.
  const draft = await api.send(
    alice,
    "GET",
    `${contracts(u.org)}/${reviewedId}/versions/1`,
  );
  assert.equal(draft.body.valid, false);
  assert.deepEqual(
    draft.body.problems.map((p: { code: string }) => p.code),
    ["TARGET_NOT_ALLOWED"],
  );
});

test("archived projects and systems cannot be targets", async () => {
  const t = await setUp();
  await api.sql(
    "UPDATE systems SET status = 'archived' WHERE tenant_id = $1 AND slug = $2",
    [t.org, t.system],
  );
  const archivedSystem = await create(t, document(t));
  assert.equal(archivedSystem.status, 422);
  assert.deepEqual(
    [
      archivedSystem.body.error.details[0].code,
      archivedSystem.body.error.details[0].path,
    ],
    ["TARGET_ARCHIVED", "/spec/target/system"],
  );
  const u = await setUp();
  await api.sql(
    "UPDATE projects SET status = 'archived' WHERE tenant_id = $1 AND slug = $2",
    [u.org, u.project],
  );
  const archivedProject = await create(u, document(u));
  assert.equal(
    archivedProject.body.error.details[0].path,
    "/spec/target/project",
  );
});

test("a draft saved while its target was not allowed must be saved again", async () => {
  const t = await setUp();
  const id = await created(t, document(t));
  const kind = (value: string) =>
    api.sql(
      "UPDATE environments SET kind = $3 WHERE tenant_id = $1 AND name = $2",
      [t.org, t.environment, value],
    );
  await kind("staging");
  const saved = await save(t, id, 1, {
    source: document(t, { owner: "edited" }),
    revision: 1,
  });
  assert.equal(saved.body.valid, false);
  assert.equal(saved.body.checksum, null);
  await kind("sandbox");
  // Nothing is wrong now, but the stored draft has no normalized form until it is saved again.
  const read = await api.send(
    alice,
    "GET",
    `${contracts(t.org)}/${id}/versions/1`,
  );
  assert.equal(read.body.valid, false);
  assert.deepEqual(
    read.body.problems.map((p: { code: string }) => p.code),
    ["SAVE_AGAIN"],
  );
  const again = await save(t, id, 1, {
    source: document(t, { owner: "edited" }),
    revision: 2,
  });
  assert.equal(again.body.valid, true);
});

test("validating saves nothing and reports problems", async () => {
  const t = await setUp();
  const validate = (body: object) =>
    api.send(erin, "POST", `${contracts(t.org)}/validate`, body);
  const fresh = await validate({ source: document(t) });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.body.valid, true);
  assert.equal(fresh.body.checksum, checksum(document(t)));
  const id = await created(t, document(t));
  // As a version of the contract: its draft, version 1, by default.
  const asDraft = await validate({
    source: document(t, { version: 2 }),
    contractId: id,
  });
  assert.deepEqual(
    asDraft.body.problems.map((p: { code: string }) => p.code),
    ["VERSION_MISMATCH"],
  );
  const asNext = await validate({
    source: document(t, { version: 2 }),
    contractId: id,
    version: 2,
  });
  assert.equal(asNext.body.valid, true);
  const [{ n }] = (await api.sql<{ n: number }>(
    "SELECT count(*)::int AS n FROM contract_versions WHERE contract_id = $1",
    [id],
  )) as [{ n: number }];
  assert.equal(n, 1);
});

test("publishing a first version counts against the organization's contract limit", async () => {
  const t = await setUp();
  const ids: string[] = [];
  for (const name of ["a", "b", "c", "d"]) {
    const source = document(t, { name });
    const id = await created(t, source);
    ids.push(id);
    const result = await publish(t, id, {
      version: 1,
      revision: 1,
      checksum: checksum(source),
    });
    assert.equal(result.status, name === "d" ? 409 : 200, name);
    if (name === "d")
      assert.equal(result.body.error.code, "CONTRACT_LIMIT_REACHED");
  }
  // A new version of a contract already published does not count again.
  const source = document(t, { name: "a", version: 2 });
  await save(t, ids[0] ?? "", 2, { source });
  const update = await publish(t, ids[0] ?? "", {
    version: 2,
    revision: 1,
    checksum: checksum(source),
  });
  assert.equal(update.status, 200, JSON.stringify(update.body));
});

test("an event type may be used by at most 20 rules of the organization's current versions", async () => {
  const many = await createTestApi({ TENANT_MAX_ACTIVE_CONTRACTS: "100" });
  try {
    const owner = await many.createUser("owner");
    const org = await many.createOrganization(owner);
    const n = ++counter;
    const target = {
      project: `p-${n}`,
      system: `s-${n}`,
      environment: `e-${n}`,
    };
    await many.sql(
      `WITH p AS (INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'P', $2) RETURNING id),
       s AS (INSERT INTO systems (tenant_id, project_id, name, slug) SELECT $1, p.id, 'S', $3 FROM p RETURNING id)
       INSERT INTO environments (tenant_id, system_id, name, kind) SELECT $1, s.id, $4, 'sandbox' FROM s`,
      [org, target.project, target.system, target.environment],
    );
    let first = "";
    for (let i = 0; i <= 20; i++) {
      const source = document(target, {
        name: `rule-${i}`,
        eventType: "com.example.shared",
      });
      const createdContract = await many.send(owner, "POST", contracts(org), {
        source,
      });
      assert.equal(createdContract.status, 201);
      const result = await many.send(
        owner,
        "POST",
        `${contracts(org)}/${createdContract.body.id}/publish`,
        {
          version: 1,
          revision: 1,
          checksum: checksum(source),
        },
      );
      assert.equal(result.status, i < 20 ? 200 : 409, `contract ${i}`);
      if (i === 20) assert.equal(result.body.error.code, "RULE_LIMIT_REACHED");
      if (i === 0) first = createdContract.body.id;
    }
    // A new version of a contract replaces its current one, so its rules are not counted twice.
    const next = document(target, {
      name: "rule-0",
      version: 2,
      eventType: "com.example.shared",
    });
    const saved = await many.send(
      owner,
      "PUT",
      `${contracts(org)}/${first}/versions/2`,
      {
        source: next,
      },
    );
    assert.equal(saved.status, 201);
    const replaced = await many.send(
      owner,
      "POST",
      `${contracts(org)}/${first}/publish`,
      {
        version: 2,
        revision: 1,
        checksum: checksum(next),
      },
    );
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  } finally {
    await many.close();
  }
});

test("a contract of another organization is not found, and lists hold only the organization's own", async () => {
  const t = await setUp();
  const other = await setUp();
  const id = await created(other, document(other));
  const read = await api.send(alice, "GET", `${contracts(t.org)}/${id}`);
  assert.equal(read.status, 404);
  const list = await api.send(alice, "GET", contracts(t.org));
  assert.deepEqual(list.body.items, []);
});

test("a contract has at most 100 versions", async () => {
  const t = await setUp();
  const source = document(t);
  const id = await created(t, source);
  await publish(t, id, { version: 1, revision: 1, checksum: checksum(source) });
  // Versions 2 to 100, published, written as the superuser.
  await api.sql(
    `INSERT INTO contract_versions (tenant_id, contract_id, version, state, source, document,
       checksum, created_by, updated_by, published_by, published_at, effective_at)
     SELECT tenant_id, contract_id, n, 'published', source, document, checksum, created_by,
       updated_by, published_by, published_at, effective_at
     FROM contract_versions, generate_series(2, 100) AS n
     WHERE contract_id = $1 AND version = 1`,
    [id],
  );
  const refused = await save(t, id, 101, {
    source: document(t, { version: 101 }),
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "VERSION_LIMIT_REACHED");
});

test("requests that cannot mean anything are refused before they change anything", async () => {
  const t = await setUp();
  const id = await created(t, document(t));
  await publish(t, id, {
    version: 1,
    revision: 1,
    checksum: checksum(document(t)),
  });
  // A revision belongs to an existing draft.
  const withRevision = await save(t, id, 2, {
    source: document(t, { version: 2 }),
    revision: 1,
  });
  assert.equal(withRevision.status, 400);
  // 65,536 characters at most, but 64 KiB of UTF-8 at most too.
  const wide = `${document(t)}# ${"é".repeat(33_000)}\n`;
  assert.ok(wide.length < 65_536 && Buffer.byteLength(wide) > 65_536);
  const tooLarge = await create(
    t,
    wide.replace("name: checkout", "name: wide"),
  );
  assert.equal(tooLarge.status, 422);
  assert.equal(tooLarge.body.error.details[0].code, "DOCUMENT_TOO_LARGE");
  // Another organization's contract is not found, here as everywhere.
  const other = await setUp();
  const foreign = await created(other, document(other));
  const validated = await api.send(
    alice,
    "POST",
    `${contracts(t.org)}/validate`,
    {
      source: document(t),
      contractId: foreign,
    },
  );
  assert.equal(validated.status, 404);
});

test("a non-member cannot read another organization's contract", async () => {
  const t = await setUp();
  const id = await created(t, document(t));
  const bob = await api.createUser(`bob-${++counter}`);
  const bobs = await api.createOrganization(bob, "Bob's");
  const read = await api.send(bob, "GET", `${contracts(bobs)}/${id}`);
  assert.equal(read.status, 404);
  const direct = await api.send(bob, "GET", `${contracts(t.org)}/${id}`);
  assert.equal(direct.status, 404);
});
