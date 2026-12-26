// Contracts, evaluation state and the evaluator's role (ADR-0013, ADR-0014 section 12), each role logged
// in with its own password. The catalog test checks grants and policies; these check what they allow and
// refuse in practice, including what triggers enforce for every role.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { migrate } from "../scripts/migrations.ts";
import {
  createTestDatabase,
  query,
  seedTenant,
  type Tenant,
  type TestDatabase,
} from "./harness.ts";

let database: TestDatabase;
let a: Scope;
let b: Scope;

interface Registry {
  projectId: string;
  systemId: string;
  environmentId: string;
  credentialId: string;
  eventId: string;
}
interface Scope extends Tenant, Registry {
  versionId: string;
}

const DENIED = { code: "42501" };
const FOREIGN_KEY = { code: "23503" };
const UNIQUE = { code: "23505" };
const CHECK = { code: "23514" };
const FROZEN = { code: "23000" };
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const admin = <T extends object>(text: string, values?: unknown[]) =>
  query<T>(database.adminUrl, text, values);
const asTenant = (scope: Tenant) => ({ "app.tenant_id": scope.tenantId });
const asUser = (scope: Tenant, userId = scope.userId) => ({
  "app.tenant_id": scope.tenantId,
  "app.user_id": userId,
});
const SOURCE = "apiVersion: continuityos.io/v1alpha1\n";
const DOCUMENT = JSON.stringify({ kind: "BusinessContinuityContract" });
const EVALUATION_TABLES = [
  "contract_rule_keys",
  "contract_rule_evidence",
  "contract_instances",
  "contract_correlations",
  "contract_watermarks",
  "contract_version_tracking",
  "contract_deadlines",
  "invariant_evaluations",
  "evaluator_dead_letters",
  "contract_key_secrets",
] as const;

/** A project, system, environment of `kind`, credential and one stored event, written as the superuser. */
async function seedRegistry(
  adminUrl: string,
  tenant: Tenant,
  name: string,
  kind = "sandbox",
): Promise<Registry> {
  const [ids] = await query<Omit<Registry, "eventId">>(
    adminUrl,
    `WITH p AS (
       INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'Shop', $4) RETURNING id
     ), s AS (
       INSERT INTO systems (tenant_id, project_id, name, slug)
       SELECT $1, p.id, 'System', $4 FROM p RETURNING id, project_id
     ), e AS (
       INSERT INTO environments (tenant_id, system_id, name, kind)
       SELECT $1, s.id, $5, $5 FROM s RETURNING id
     ), c AS (
       INSERT INTO agent_credentials (tenant_id, environment_id, name, token_hash, expires_at, created_by)
       SELECT $1, e.id, 'Producer', $3, now() + interval '1 day', $2 FROM e RETURNING id
     )
     SELECT s.project_id AS "projectId", s.id AS "systemId", e.id AS "environmentId",
       c.id AS "credentialId"
     FROM s, e, c`,
    [
      tenant.tenantId,
      tenant.userId,
      sha256(randomBytes(16).toString("hex")),
      `shop-${name}`,
      kind,
    ],
  );
  assert.ok(ids);
  const eventId = await storeEvent(adminUrl, tenant, ids, `e-${name}`);
  return { ...ids, eventId };
}

async function storeEvent(
  adminUrl: string,
  tenant: Tenant,
  ids: Omit<Registry, "eventId">,
  eventId: string,
): Promise<string> {
  const [event] = await query<{ id: string }>(
    adminUrl,
    `INSERT INTO event_inbox (tenant_id, project_id, system_id, environment_id, credential_id,
       event_id, source, type, event_time, received_at, clock_skew, correlation_id, content_hash,
       envelope, data)
     VALUES ($1, $2, $3, $4, $5, $6, '/shop', 'com.example.order.created', now(), now(), false,
       'c-1', $7, '{}', '{"orderId": "o-1"}')
     RETURNING id`,
    [
      tenant.tenantId,
      ids.projectId,
      ids.systemId,
      ids.environmentId,
      ids.credentialId,
      eventId,
      sha256(eventId),
    ],
  );
  return event?.id ?? "";
}

/** An organization with a registry, an event, and a contract with one published version. */
async function seedScope(name: string): Promise<Scope> {
  const tenant = await seedTenant(database, name);
  const registry = await seedRegistry(database.adminUrl, tenant, name);
  const scope = { ...tenant, ...registry };
  const contractId = await createContract(scope, `checkout-${name}`);
  const versionId = await createDraft(scope, contractId, 1);
  await publish(scope, versionId);
  return { ...scope, versionId };
}

const createContract = (
  scope: Tenant & Omit<Registry, "eventId" | "credentialId">,
  name: string,
) =>
  database.asApp(asUser(scope), async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO contracts (tenant_id, project_id, system_id, environment_id, name, process,
         created_by)
       VALUES ($1, $2, $3, $4, $5, 'checkout', $6) RETURNING id`,
      [
        scope.tenantId,
        scope.projectId,
        scope.systemId,
        scope.environmentId,
        name,
        scope.userId,
      ],
    );
    return rows[0]?.id ?? "";
  });

const createDraft = (scope: Tenant, contractId: string, version: number) =>
  database.asApp(asUser(scope), async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO contract_versions (tenant_id, contract_id, version, source, document, checksum,
         created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
      [
        scope.tenantId,
        contractId,
        version,
        SOURCE,
        DOCUMENT,
        sha256(DOCUMENT),
        scope.userId,
      ],
    );
    return rows[0]?.id ?? "";
  });

const publish = (scope: Tenant, versionId: string, userId = scope.userId) =>
  database.asApp(asUser(scope, userId), (client) =>
    client.query(
      "UPDATE contract_versions SET state = 'published', reviewer_note = 'Reviewed' WHERE id = $1",
      [versionId],
    ),
  );

/** A member of `scope` with `role`, added by the superuser. */
async function member(scope: Tenant, role: string): Promise<string> {
  const [user] = await admin<{ id: string }>(
    `INSERT INTO users (oidc_issuer, oidc_subject) VALUES ('https://issuer.test', $1) RETURNING id`,
    [randomBytes(8).toString("hex")],
  );
  await admin(
    "INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)",
    [scope.tenantId, user?.id, role],
  );
  return user?.id ?? "";
}

/** A key row and a key instance of `scope`'s published version, as the evaluator writes them. */
const newInstance = (scope: Scope) =>
  database.asRole("continuityos_evaluator", asTenant(scope), async (client) => {
    const { rows: keys } = await client.query<{ id: string }>(
      `INSERT INTO contract_rule_keys (tenant_id, contract_version_id, invariant_id, key_hash)
       VALUES ($1, $2, 'payment-at-most-once', $3) RETURNING id`,
      [scope.tenantId, scope.versionId, randomBytes(32)],
    );
    const keyId = keys[0]?.id ?? "";
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO contract_instances (tenant_id, contract_version_id, invariant_id, kind, key_id)
       VALUES ($1, $2, 'payment-at-most-once', 'key', $3) RETURNING id`,
      [scope.tenantId, scope.versionId, keyId],
    );
    return { keyId, instanceId: rows[0]?.id ?? "" };
  });

const addDeadline = (scope: Scope, instanceId: string) =>
  database.asRole("continuityos_evaluator", asTenant(scope), async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO contract_deadlines (tenant_id, kind, instance_id, cutoff, next_check_at)
       VALUES ($1, 'instance', $2, now(), now()) RETURNING id`,
      [scope.tenantId, instanceId],
    );
    return rows[0]?.id ?? "";
  });

const insertResult = (
  scope: Scope,
  instanceId: string,
  sequence: number,
  supersedes: string | null = null,
) =>
  database.asRole("continuityos_evaluator", asTenant(scope), async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO invariant_evaluations (tenant_id, contract_version_id, invariant_id,
         instance_id, sequence, result, supersedes)
       VALUES ($1, $2, 'payment-at-most-once', $3, $4, 'pass', $5) RETURNING id`,
      [scope.tenantId, scope.versionId, instanceId, sequence, supersedes],
    );
    return rows[0]?.id ?? "";
  });

before(async () => {
  database = await createTestDatabase();
  a = await seedScope("a");
  b = await seedScope("b");
});
after(() => database?.drop());

test("each organization gets a key secret that only the evaluator can read", async () => {
  const secret = (scope: Tenant) =>
    database.asRole(
      "continuityos_evaluator",
      asTenant(scope),
      async (client) => {
        const { rows } = await client.query<{
          tenant_id: string;
          secret: Buffer;
        }>("SELECT tenant_id, secret FROM contract_key_secrets");
        return rows;
      },
    );
  const [ofA] = await secret(a);
  const [ofB] = await secret(b);
  assert.equal(ofA?.tenant_id, a.tenantId);
  assert.equal(ofA?.secret.length, 32);
  assert.notDeepEqual(ofA?.secret, ofB?.secret);
  await assert.rejects(
    database.asApp(asTenant(a), (client) =>
      client.query("SELECT secret FROM contract_key_secrets"),
    ),
    DENIED,
  );
  await assert.rejects(
    database.asRole("continuityos_worker", asTenant(a), (client) =>
      client.query("SELECT secret FROM contract_key_secrets"),
    ),
    DENIED,
  );
});

test("publishing freezes a version and takes its publisher and times from the database", async () => {
  const [row] = await database.asApp(asTenant(a), async (client) => {
    const { rows } = await client.query<{
      gap: string;
      state: string;
      published_by: string;
    }>(
      `SELECT state, published_by, (effective_at - published_at)::text AS gap
       FROM contract_versions WHERE id = $1`,
      [a.versionId],
    );
    return rows;
  });
  assert.deepEqual(row, {
    state: "published",
    published_by: a.userId,
    gap: "00:00:10",
  });
  for (const change of [
    "UPDATE contract_versions SET source = 'changed' WHERE id = $1",
    "UPDATE contract_versions SET reviewer_note = 'later' WHERE id = $1",
  ])
    await assert.rejects(
      database.asApp(asTenant(a), (client) =>
        client.query(change, [a.versionId]),
      ),
      FROZEN,
    );
  // Not even the superuser, through anything that fires triggers, TRUNCATE included.
  await assert.rejects(
    admin("UPDATE contract_versions SET document = '{}' WHERE id = $1", [
      a.versionId,
    ]),
    FROZEN,
  );
  await assert.rejects(
    admin("DELETE FROM contract_versions WHERE id = $1", [a.versionId]),
    FROZEN,
  );
  for (const table of ["contract_versions", "contracts"])
    await assert.rejects(admin(`TRUNCATE ${table} CASCADE`), FROZEN);
});

test("publishing changes nothing that was reviewed, and only an active owner or admin publishes", async () => {
  const contractId = await createContract(a, "reviewed");
  const draft = await createDraft(a, contractId, 1);
  await assert.rejects(
    database.asApp(asUser(a), (client) =>
      client.query(
        "UPDATE contract_versions SET state = 'published', source = 'unseen' WHERE id = $1",
        [draft],
      ),
    ),
    FROZEN,
  );
  await assert.rejects(publish(a, draft, await member(a, "engineer")), DENIED);
  const formerAdmin = await member(a, "admin");
  await admin(
    "UPDATE memberships SET status = 'disabled' WHERE tenant_id = $1 AND user_id = $2",
    [a.tenantId, formerAdmin],
  );
  await assert.rejects(publish(a, draft, formerAdmin), DENIED);
  // A publishing transaction that is already 5 s old could commit after its version took effect.
  await assert.rejects(
    database.asApp(asUser(a), async (client) => {
      await client.query("SELECT pg_sleep(5.1)");
      await client.query(
        "UPDATE contract_versions SET state = 'published' WHERE id = $1",
        [draft],
      );
    }),
    { code: "55000" },
  );
  const anAdmin = await member(a, "admin");
  await publish(a, draft, anAdmin);
  const [published] = await admin<{ published_by: string }>(
    "SELECT published_by FROM contract_versions WHERE id = $1",
    [draft],
  );
  assert.equal(published?.published_by, anAdmin);
});

test("a draft can change but not move, and a contract has at most one", async () => {
  const contractId = await createContract(a, "drafts");
  const draft = await createDraft(a, contractId, 1);
  await database.asApp(asUser(a), (client) =>
    client.query(
      "UPDATE contract_versions SET source = 'second', revision = 2 WHERE id = $1",
      [draft],
    ),
  );
  await assert.rejects(createDraft(a, contractId, 2), UNIQUE);
  await assert.rejects(
    admin("UPDATE contract_versions SET version = 9 WHERE id = $1", [draft]),
    FROZEN,
  );
  // Published only with a document, which an invalid draft lacks.
  await database.asApp(asUser(a), (client) =>
    client.query(
      "UPDATE contract_versions SET document = NULL, checksum = NULL WHERE id = $1",
      [draft],
    ),
  );
  await assert.rejects(publish(a, draft), CHECK);
});

test("a contract may target sandbox, development and test environments only", async () => {
  for (const [kind, allowed] of [
    ["development", true],
    ["test", true],
    ["staging", false],
  ] as const) {
    const registry = await seedRegistry(
      database.adminUrl,
      a,
      `kind-${kind}`,
      kind,
    );
    const created = createContract({ ...a, ...registry }, `on-${kind}`);
    if (allowed) assert.ok(await created);
    else await assert.rejects(created, CHECK);
  }
});

test("the evaluator reads its organization's published versions only, without their text", async () => {
  const contractId = await createContract(a, "unpublished");
  const draft = await createDraft(a, contractId, 1);
  const visible = await database.asRole(
    "continuityos_evaluator",
    asTenant(a),
    async (client) => {
      const { rows } = await client.query<{ id: string }>(
        "SELECT id, document, checksum, effective_at FROM contract_versions",
      );
      return rows.map((row) => row.id);
    },
  );
  assert.ok(visible.includes(a.versionId));
  assert.ok(!visible.includes(draft) && !visible.includes(b.versionId));
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(a), (client) =>
      client.query("SELECT source FROM contract_versions"),
    ),
    DENIED,
  );
  // Nor can it keep state or results for the draft, though a foreign key alone would allow it.
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(a), (client) =>
      client.query(
        `INSERT INTO contract_rule_keys (tenant_id, contract_version_id, invariant_id, key_hash)
         VALUES ($1, $2, 'x', $3)`,
        [a.tenantId, draft, randomBytes(32)],
      ),
    ),
    FOREIGN_KEY,
  );
  // The trigger checks the state itself, so a role that can see drafts is refused too.
  await assert.rejects(
    admin(
      `INSERT INTO contract_rule_keys (tenant_id, contract_version_id, invariant_id, key_hash)
       VALUES ($1, $2, 'x', $3)`,
      [a.tenantId, draft, randomBytes(32)],
    ),
    FOREIGN_KEY,
  );
});

test("evaluation state and results of one organization are invisible to another", async () => {
  const { instanceId } = await newInstance(a);
  await addDeadline(a, instanceId);
  await insertResult(a, instanceId, 1);
  await database.asRole(
    "continuityos_evaluator",
    asTenant(a),
    async (client) => {
      await client.query(
        `INSERT INTO contract_correlations (tenant_id, contract_version_id, correlation_id,
           first_received_at, last_received_at)
         VALUES ($1, $2, 'c-invisible', now(), now())`,
        [a.tenantId, a.versionId],
      );
      await client.query(
        "INSERT INTO contract_watermarks (tenant_id, through) VALUES ($1, now())",
        [a.tenantId],
      );
      await client.query(
        `INSERT INTO contract_version_tracking (tenant_id, contract_version_id, tracked)
         VALUES ($1, $2, 1)`,
        [a.tenantId, a.versionId],
      );
    },
  );
  const counts = (scope: Tenant) =>
    database.asRole(
      "continuityos_evaluator",
      asTenant(scope),
      async (client) => {
        const result: Record<string, number> = {};
        for (const table of EVALUATION_TABLES) {
          const { rows } = await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1`,
            [a.tenantId],
          );
          result[table] = rows[0]?.n ?? -1;
        }
        return result;
      },
    );
  assert.deepEqual(
    Object.values(await counts(b)),
    EVALUATION_TABLES.map(() => 0),
  );
  const fromA = await counts(a);
  for (const table of EVALUATION_TABLES.filter(
    (name) =>
      name !== "contract_rule_evidence" && name !== "evaluator_dead_letters",
  ))
    assert.ok((fromA[table] ?? 0) > 0, `${table} holds rows of a`);
  const [appSees] = await database.asApp(asTenant(b), async (client) => {
    const { rows } = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM invariant_evaluations",
    );
    return rows;
  });
  assert.equal(appSees?.n, 0);
  // Nor can the evaluator write into another organization from inside its own: row-level security
  // refuses the row, and a watermark, which no trigger checks, shows that it does.
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(b), (client) =>
      client.query(
        "INSERT INTO contract_watermarks (tenant_id, through) VALUES ($1, now())",
        [a.tenantId],
      ),
    ),
    DENIED,
  );
  // State for another organization's version is refused before that, because b cannot see it.
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(b), (client) =>
      client.query(
        `INSERT INTO contract_rule_keys (tenant_id, contract_version_id, invariant_id, key_hash)
         VALUES ($1, $2, 'x', $3)`,
        [a.tenantId, a.versionId, randomBytes(32)],
      ),
    ),
    FOREIGN_KEY,
  );
});

test("results are never changed or deleted, and a correction supersedes a result of its own instance", async () => {
  const { instanceId } = await newInstance(a);
  const first = await insertResult(a, instanceId, 1);
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(a), (client) =>
      client.query(
        "UPDATE invariant_evaluations SET result = 'fail' WHERE id = $1",
        [first],
      ),
    ),
    DENIED,
  );
  await assert.rejects(
    admin("UPDATE invariant_evaluations SET result = 'fail' WHERE id = $1", [
      first,
    ]),
    FROZEN,
  );
  await assert.rejects(
    admin("DELETE FROM invariant_evaluations WHERE id = $1", [first]),
    FROZEN,
  );
  await assert.rejects(admin("TRUNCATE invariant_evaluations"), FROZEN);
  await assert.rejects(insertResult(a, instanceId, 1), UNIQUE);
  const other = await newInstance(a);
  await assert.rejects(
    insertResult(a, other.instanceId, 2, first),
    FOREIGN_KEY,
  );
  assert.ok(await insertResult(a, instanceId, 2, first));
});

test("an instance belongs to its key's version and rule", async () => {
  const { keyId } = await newInstance(a);
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(a), (client) =>
      client.query(
        `INSERT INTO contract_instances (tenant_id, contract_version_id, invariant_id, kind, key_id,
           start_record_id)
         VALUES ($1, $2, 'another-rule', 'start', $3, $4)`,
        [a.tenantId, a.versionId, keyId, a.eventId],
      ),
    ),
    FOREIGN_KEY,
  );
});

test("outside an organization, the evaluator can find, claim, park and release every deadline, and nothing else", async () => {
  const ofA = await newInstance(a);
  const ofB = await newInstance(b);
  await addDeadline(a, ofA.instanceId);
  await addDeadline(b, ofB.instanceId);
  const mine = [ofA.instanceId, ofB.instanceId];
  // The sweep's own form: claim with FOR UPDATE SKIP LOCKED, under both policies.
  const claimed = await database.asRole(
    "continuityos_evaluator",
    {},
    async (client) => {
      const { rows } = await client.query<{ instance_id: string }>(
        `WITH due AS (
           SELECT id FROM contract_deadlines
           WHERE NOT parked AND next_check_at <= now() AND instance_id = ANY($1)
           ORDER BY next_check_at LIMIT 100
           FOR UPDATE SKIP LOCKED
         )
         UPDATE contract_deadlines AS d
         SET claimed_until = now() + interval '30 seconds', attempts = d.attempts + 1
         FROM due WHERE d.id = due.id
         RETURNING d.instance_id`,
        [mine],
      );
      return rows.map((row) => row.instance_id).sort();
    },
  );
  assert.deepEqual(claimed, [...mine].sort());
  // Parking and releasing are claims too.
  for (const change of [
    "UPDATE contract_deadlines SET parked = true WHERE instance_id = $1",
    "UPDATE contract_deadlines SET parked = false, attempts = 0 WHERE instance_id = $1",
  ])
    await database.asRole("continuityos_evaluator", {}, (client) =>
      client.query(change, [ofA.instanceId]),
    );
  for (const change of [
    "UPDATE contract_deadlines SET cutoff = now() + interval '1 day' WHERE instance_id = $1",
    "UPDATE contract_deadlines SET next_check_at = now() + interval '1 day' WHERE instance_id = $1",
  ])
    await assert.rejects(
      database.asRole("continuityos_evaluator", {}, (client) =>
        client.query(change, [ofA.instanceId]),
      ),
      DENIED,
    );
  // Inside its organization, waiting reschedules and releases the claim.
  const rescheduled = await database.asRole(
    "continuityos_evaluator",
    asTenant(a),
    async (client) =>
      (
        await client.query(
          `UPDATE contract_deadlines SET next_check_at = now() + interval '1 second',
             claimed_until = NULL, attempts = 0
           WHERE instance_id = $1`,
          [ofA.instanceId],
        )
      ).rowCount,
  );
  assert.equal(rescheduled, 1);
  // Inserting and deleting need the organization, and so does reading anything but deadlines.
  const unclaimed = await newInstance(a);
  await assert.rejects(
    database.asRole("continuityos_evaluator", {}, (client) =>
      client.query(
        `INSERT INTO contract_deadlines (tenant_id, kind, instance_id, cutoff, next_check_at)
         VALUES ($1, 'instance', $2, now(), now())`,
        [a.tenantId, unclaimed.instanceId],
      ),
    ),
    DENIED,
  );
  const deleted = await database.asRole(
    "continuityos_evaluator",
    {},
    async (client) =>
      (await client.query("DELETE FROM contract_deadlines")).rowCount,
  );
  assert.equal(deleted, 0);
  const seen = await database.asRole(
    "continuityos_evaluator",
    {},
    async (client) => {
      const counts: number[] = [];
      for (const table of [
        ...EVALUATION_TABLES.filter((name) => name !== "contract_deadlines"),
        "event_inbox",
        "contract_versions",
        "contracts",
      ]) {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${table}`,
        );
        counts.push(rows[0]?.n ?? -1);
      }
      return counts;
    },
  );
  assert.ok(seen.every((n) => n === 0));
  const insideA = await database.asRole(
    "continuityos_evaluator",
    asTenant(a),
    async (client) => {
      const { rows } = await client.query<{ tenant_id: string }>(
        "SELECT DISTINCT tenant_id FROM contract_deadlines",
      );
      return rows.map((row) => row.tenant_id);
    },
  );
  assert.deepEqual(insideA, [a.tenantId]);
});

test("a correlation has one deadline, and no deadline points at another organization's state", async () => {
  await database.asRole(
    "continuityos_evaluator",
    asTenant(a),
    async (client) => {
      await client.query(
        `INSERT INTO contract_correlations (tenant_id, contract_version_id, correlation_id,
           first_received_at, last_received_at, cutoff)
         VALUES ($1, $2, 'c-closing', now(), now(), now())`,
        [a.tenantId, a.versionId],
      );
      await client.query(
        `INSERT INTO contract_deadlines (tenant_id, kind, contract_version_id, correlation_id,
           cutoff, next_check_at)
         VALUES ($1, 'correlation', $2, 'c-closing', now(), now())`,
        [a.tenantId, a.versionId],
      );
    },
  );
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(a), (client) =>
      client.query(
        `INSERT INTO contract_deadlines (tenant_id, kind, contract_version_id, correlation_id,
           cutoff, next_check_at)
         VALUES ($1, 'correlation', $2, 'c-closing', now(), now())`,
        [a.tenantId, a.versionId],
      ),
    ),
    UNIQUE,
  );
  const ofB = await newInstance(b);
  await assert.rejects(addDeadline(a, ofB.instanceId), FOREIGN_KEY);
  await assert.rejects(
    database.asRole("continuityos_evaluator", asTenant(a), (client) =>
      client.query(
        `INSERT INTO contract_deadlines (tenant_id, kind, instance_id, contract_version_id,
           cutoff, next_check_at)
         VALUES ($1, 'instance', NULL, $2, now(), now())`,
        [a.tenantId, a.versionId],
      ),
    ),
    CHECK,
  );
});

test("each consumer writes and sees only its own processing records and attempts", async () => {
  const consumers = {
    continuityos_worker: "correlation-projector",
    continuityos_evaluator: "contract-evaluator",
  } as const;
  for (const [role, own] of Object.entries(consumers) as [
    keyof typeof consumers,
    string,
  ][]) {
    const other = Object.values(consumers).find((name) => name !== own) ?? "";
    await database.asRole(role, asTenant(a), (client) =>
      client.query(
        "INSERT INTO processed_events (consumer, tenant_id, record_id) VALUES ($1, $2, $3)",
        [own, a.tenantId, a.eventId],
      ),
    );
    await assert.rejects(
      database.asRole(role, asTenant(a), (client) =>
        client.query(
          "INSERT INTO processed_events (consumer, tenant_id, record_id) VALUES ($1, $2, $3)",
          [other, a.tenantId, a.eventId],
        ),
      ),
      DENIED,
    );
    await database.asRole(role, {}, (client) =>
      client.query(
        `INSERT INTO consumer_attempts (consumer, consumer_group, topic, kafka_partition,
           committed_offset, attempts)
         VALUES ($1, 'group', 'continuity.events.v1', 0, 7, 1)`,
        [own],
      ),
    );
    await assert.rejects(
      database.asRole(role, {}, (client) =>
        client.query(
          `INSERT INTO consumer_attempts (consumer, consumer_group, topic, kafka_partition,
             committed_offset, attempts)
           VALUES ($1, 'group', 'continuity.events.v1', 1, 7, 1)`,
          [other],
        ),
      ),
      DENIED,
    );
  }
  for (const [role, own] of Object.entries(consumers) as [
    keyof typeof consumers,
    string,
  ][]) {
    const seen = await database.asRole(role, asTenant(a), async (client) => {
      const processed = await client.query<{ consumer: string }>(
        "SELECT DISTINCT consumer FROM processed_events",
      );
      const attempts = await client.query<{ consumer: string }>(
        "SELECT DISTINCT consumer FROM consumer_attempts",
      );
      const reset = await client.query(
        "UPDATE consumer_attempts SET attempts = 0 WHERE consumer <> $1",
        [own],
      );
      return {
        processed: processed.rows.map((row) => row.consumer),
        attempts: attempts.rows.map((row) => row.consumer),
        reset: reset.rowCount,
      };
    });
    assert.deepEqual(seen, { processed: [own], attempts: [own], reset: 0 });
  }
  // Any other role, including one added later, is no consumer at all.
  const consumerOf = async (
    run: <T>(
      task: (client: {
        query: (
          text: string,
        ) => Promise<{ rows: { consumer: string | null }[] }>;
      }) => Promise<T>,
    ) => Promise<T>,
  ) =>
    run(async (client) => {
      const { rows } = await client.query(
        "SELECT continuityos.current_consumer() AS consumer",
      );
      return rows[0]?.consumer;
    });
  for (const role of ["continuityos_ingest", "continuityos_relay"] as const)
    assert.equal(
      await consumerOf((task) => database.asRole(role, {}, task)),
      null,
      role,
    );
  assert.equal(
    await consumerOf((task) => database.asApp({}, task)),
    null,
    "continuityos_app",
  );
});

test("evidence goes with its event, and a dead letter is recorded even without one", async () => {
  const eventId = await storeEvent(database.adminUrl, a, a, "e-gone");
  const { keyId } = await newInstance(a);
  const missing = "00000000-0000-7000-8000-000000000000";
  await database.asRole(
    "continuityos_evaluator",
    asTenant(a),
    async (client) => {
      await client.query(
        `INSERT INTO contract_rule_evidence (tenant_id, key_id, record_id, role, event_time,
           received_at, clock_skew)
         VALUES ($1, $2, $3, 'match', now(), now(), false)`,
        [a.tenantId, keyId, eventId],
      );
      // A message whose event does not exist must still be recorded, or its partition would stop.
      for (const record of [eventId, missing])
        await client.query(
          `INSERT INTO evaluator_dead_letters (tenant_id, record_id, type, received_at, reason)
           VALUES ($1, $2, 'com.example.order.created', now(), 'PROCESSING_FAILED')`,
          [a.tenantId, record],
        );
    },
  );
  // Only the retention job will delete events; here the superuser stands in for it.
  await admin("DELETE FROM event_inbox WHERE id = $1", [eventId]);
  const [left] = await admin<{ evidence: number; letters: number }>(
    `SELECT (SELECT count(*)::int FROM contract_rule_evidence WHERE record_id = $1) AS evidence,
       (SELECT count(*)::int FROM evaluator_dead_letters WHERE record_id = ANY($2)) AS letters`,
    [eventId, [eventId, missing]],
  );
  assert.deepEqual(left, { evidence: 0, letters: 2 });
});

test("the migration gives existing organizations a key secret, and its down restores the event tables", async () => {
  const fresh = await createTestDatabase();
  try {
    const migrated = await consumerShape(fresh.adminUrl);
    await migrate(fresh.migratorUrl, "down", 1);
    const existing = await seedTenant(fresh, "existing");
    await migrate(fresh.migratorUrl, "up");
    const [secret] = await query<{ n: number }>(
      fresh.adminUrl,
      "SELECT count(*)::int AS n FROM contract_key_secrets WHERE tenant_id = $1",
      [existing.tenantId],
    );
    assert.equal(secret?.n, 1);

    // The evaluator's processing records go with the down migration, so that a later up evaluates
    // those events again; the worker's stay.
    const registry = await seedRegistry(fresh.adminUrl, existing, "existing");
    await query(
      fresh.adminUrl,
      `INSERT INTO processed_events (consumer, tenant_id, record_id)
       VALUES ('correlation-projector', $1, $2), ('contract-evaluator', $1, $2)`,
      [existing.tenantId, registry.eventId],
    );
    await migrate(fresh.migratorUrl, "down", 1);
    const [left] = await query<{ consumers: string[] }>(
      fresh.adminUrl,
      "SELECT array_agg(consumer ORDER BY consumer) AS consumers FROM processed_events",
    );
    assert.deepEqual(left?.consumers, ["correlation-projector"]);
    const restored = await consumerShape(fresh.adminUrl);
    assert.deepEqual(restored.columns, migrated.columnsWithoutConsumer);
    assert.deepEqual(restored.policies, migrated.policiesWithoutOwnConsumer);
    assert.equal(restored.currentConsumer, false);
  } finally {
    await fresh.drop();
  }
});

/** The shape of the event tables that 0008 changes, now and as 0007 left them. */
async function consumerShape(adminUrl: string) {
  const [shape] = await query<{
    columns: string[];
    policies: string[];
    currentConsumer: boolean;
  }>(
    adminUrl,
    `SELECT
       ARRAY(SELECT attname::text FROM pg_attribute
             WHERE attrelid = 'continuityos.consumer_attempts'::regclass AND attnum > 0
               AND NOT attisdropped ORDER BY attname) AS columns,
       ARRAY(SELECT c.relname || '.' || p.polname
             FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
             WHERE c.relname IN ('consumer_attempts', 'processed_events') ORDER BY 1) AS policies,
       EXISTS (SELECT FROM pg_proc WHERE proname = 'current_consumer') AS "currentConsumer"`,
  );
  assert.ok(shape);
  return {
    ...shape,
    columnsWithoutConsumer: shape.columns.filter((name) => name !== "consumer"),
    policiesWithoutOwnConsumer: shape.policies.filter(
      (name) => !/own_consumer|evaluator_only/.test(name),
    ),
  };
}
