import { type IngestionRole, inTransaction, query } from "./harness.ts";

// The only tables without tenant_id. Adding one is a security decision, not a convenience.
const TENANT_ROOT = "organizations";
const WITHOUT_TENANT = new Set([
  TENANT_ROOT,
  "users",
  "user_idempotency_keys",
  // Kafka positions only; its policy is for the worker alone (ADR-0007, section 4).
  "consumer_attempts",
  "schema_migrations",
]);
const NOT_FOR_RUNTIME = "schema_migrations";

/** Every role a service connects with (ADR-0008, section 5). */
export const RUNTIME_ROLES = [
  "continuityos_app",
  "continuityos_ingest",
  "continuityos_relay",
  "continuityos_worker",
] as const;

/**
 * The one cross-tenant exception: the relay reads every tenant's queue and event attributes. A second
 * policy that ignores the tenant is a problem, whatever its name.
 */
const RELAY_EXCEPTION: ReadonlyMap<string, string> = new Map([
  // Policy, and its command as pg_policy records it: r is SELECT, * is every command.
  ["event_inbox.relay_reads_events", "r"],
  ["event_outbox.relay_drains_queue", "*"],
]);
/** Lookups before the tenant is known. They must match nothing once a tenant is set. */
const PRE_TENANT = new Set([
  "memberships.own_memberships",
  "invitations.by_token",
  "agent_credentials.by_agent_token_hash",
]);
/** Tables whose tenant policy is for one role only, so that other roles cannot list their rows. */
const SINGLE_ROLE_TENANT_POLICY: Readonly<Record<string, string>> = {
  agent_credentials: "continuityos_app",
};
const WORKER_ONLY = "consumer_attempts";
// PostgreSQL prints policy expressions fully parenthesized, so a leading "((a) AND " means the whole
// expression is a conjunction with `a` in it: an OR at the top would print differently.
const CURRENT_TENANT = String.raw`tenant_id = (?:continuityos\.)?current_tenant_id\(\)`;
const TENANT_COMPARISON = new RegExp(
  String.raw`^(?:\(?${CURRENT_TENANT}\)?|\(\(${CURRENT_TENANT}\) AND .+\))$`,
);
const BEFORE_TENANT =
  /^\(\((?:continuityos\.)?current_tenant_id\(\) IS NULL\) AND .+\)$/;

/**
 * Every grant to every runtime role, as `role PRIVILEGE table` or `role PRIVILEGE table(columns)`.
 * Changing a grant means changing this list, so each one is reviewed.
 */
export const EXPECTED_GRANTS: readonly string[] = [
  "continuityos_app INSERT agent_credentials(created_by,environment_id,expires_at,name,service_id,tenant_id,token_hash)",
  "continuityos_app INSERT audit_events",
  "continuityos_app INSERT environments",
  "continuityos_app INSERT idempotency_keys",
  "continuityos_app INSERT invitations",
  "continuityos_app INSERT memberships",
  "continuityos_app INSERT organizations",
  "continuityos_app INSERT projects",
  "continuityos_app INSERT service_environments",
  "continuityos_app INSERT services",
  "continuityos_app INSERT systems",
  "continuityos_app INSERT user_idempotency_keys",
  "continuityos_app INSERT users",
  "continuityos_app SELECT agent_credentials(created_at,created_by,environment_id,expires_at,id,name,revoked_at,revoked_by,scopes,service_id,tenant_id)",
  "continuityos_app SELECT correlation_summaries",
  "continuityos_app SELECT environments",
  "continuityos_app SELECT event_inbox",
  "continuityos_app SELECT idempotency_keys",
  "continuityos_app SELECT invitations",
  "continuityos_app SELECT memberships",
  "continuityos_app SELECT organizations",
  "continuityos_app SELECT projects",
  "continuityos_app SELECT service_environments",
  "continuityos_app SELECT services",
  "continuityos_app SELECT systems",
  "continuityos_app SELECT user_idempotency_keys",
  "continuityos_app SELECT users",
  "continuityos_app UPDATE agent_credentials(revoked_at,revoked_by)",
  "continuityos_app UPDATE idempotency_keys(created_at,expires_at,request_hash,response_body,response_status)",
  "continuityos_app UPDATE invitations(accepted_by,status,updated_at)",
  "continuityos_app UPDATE memberships(role,status,updated_at)",
  "continuityos_app UPDATE organizations(name,slug,status,updated_at)",
  "continuityos_app UPDATE projects(description,name,status,updated_at)",
  "continuityos_app UPDATE systems(name,owner,status,tags,updated_at)",
  "continuityos_app UPDATE user_idempotency_keys(created_at,expires_at,request_hash,response_body,response_status)",
  "continuityos_app UPDATE users(display_name,email,updated_at)",
  "continuityos_ingest INSERT event_inbox(causation_id,clock_skew,content_hash,correlation_id,credential_id,data,envelope,environment_id,event_id,event_time,project_id,received_at,sequence,service_id,source,system_id,tenant_id,traceparent,type)",
  "continuityos_ingest INSERT event_outbox(record_id,tenant_id)",
  "continuityos_ingest SELECT agent_credentials(environment_id,expires_at,id,revoked_at,scopes,service_id,tenant_id,token_hash)",
  "continuityos_ingest SELECT environments",
  "continuityos_ingest SELECT event_inbox(content_hash,environment_id,event_id,id,service_id,source,tenant_id)",
  "continuityos_ingest SELECT projects",
  "continuityos_ingest SELECT service_environments",
  "continuityos_ingest SELECT services",
  "continuityos_ingest SELECT systems",
  "continuityos_relay DELETE event_outbox",
  "continuityos_relay SELECT event_inbox(causation_id,correlation_id,environment_id,event_id,event_time,id,project_id,received_at,service_id,source,system_id,tenant_id,trace_id,traceparent,type)",
  "continuityos_relay SELECT event_outbox",
  "continuityos_relay UPDATE event_outbox(parked_at,publish_attempts)",
  "continuityos_worker INSERT consumer_attempts",
  "continuityos_worker INSERT correlation_summaries",
  "continuityos_worker INSERT processed_events",
  "continuityos_worker SELECT consumer_attempts",
  "continuityos_worker SELECT correlation_summaries",
  "continuityos_worker SELECT event_inbox(causation_id,correlation_id,environment_id,event_id,event_time,id,project_id,received_at,service_id,source,system_id,tenant_id,trace_id,traceparent,type)",
  "continuityos_worker SELECT processed_events",
  "continuityos_worker UPDATE consumer_attempts(attempts,committed_offset,updated_at)",
  "continuityos_worker UPDATE correlation_summaries(event_count,first_event_time,last_event_time,latest_record_id,latest_type,updated_at)",
];

/** How to reach a database as the superuser and as each runtime role. */
export interface CatalogDatabase {
  readonly adminUrl: string;
  readonly appUrl: string;
  readonly roleUrls: Readonly<Record<IngestionRole, string>>;
}

/**
 * Compares every table, policy, grant and runtime role with the isolation rules in ADR-0004 and
 * ADR-0008. Returns one line per problem.
 */
export async function findIsolationProblems(
  database: CatalogDatabase,
): Promise<string[]> {
  const url = database.adminUrl;
  const problems: string[] = [];

  const tables = await query<{
    name: string;
    owner: string;
    enabled: boolean;
    forced: boolean;
    tenant_column: boolean;
    tenant_nullable: boolean | null;
    policies: number;
    excess_grants: string[];
    readable: boolean;
  }>(
    url,
    `SELECT
      c.relname AS name,
      pg_get_userbyid(c.relowner) AS owner,
      c.relrowsecurity AS enabled,
      c.relforcerowsecurity AS forced,
      a.attname IS NOT NULL AS tenant_column,
      NOT a.attnotnull AS tenant_nullable,
      (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
      ARRAY(
        SELECT privilege FROM unnest(ARRAY['DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) AS privilege
        WHERE has_table_privilege('continuityos_app', c.oid, privilege)
      ) AS excess_grants,
      has_any_column_privilege('continuityos_app', c.oid, 'SELECT, INSERT, UPDATE') AS readable
    FROM pg_class c
    LEFT JOIN pg_attribute a
      ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
    WHERE c.relnamespace = 'continuityos'::regnamespace AND c.relkind IN ('r', 'p')
    ORDER BY c.relname`,
  );
  for (const table of tables) {
    const report = (problem: string) =>
      problems.push(`${table.name}: ${problem}`);
    if (table.owner !== "continuityos_migrator") report("wrong owner");
    if (table.name === NOT_FOR_RUNTIME) {
      if (table.readable) report("runtime role has access");
      continue;
    }
    if (!table.enabled) report("row-level security is not enabled");
    if (!table.forced) report("row-level security is not forced");
    if (table.policies === 0) report("no policy");
    for (const grant of table.excess_grants)
      report(`runtime role has ${grant}`);
    if (!table.tenant_column) {
      if (!WITHOUT_TENANT.has(table.name)) report("no tenant_id column");
    } else if (table.tenant_nullable) report("tenant_id can be null");
  }

  // Row-level security does not apply through a materialized view, nor through a view that runs with
  // its owner's rights.
  const views = await query<{ name: string; kind: string; invoker: boolean }>(
    url,
    `SELECT c.relname AS name, c.relkind AS kind,
       coalesce('security_invoker=true' = ANY (c.reloptions), false) AS invoker
     FROM pg_class c
     WHERE c.relnamespace = 'continuityos'::regnamespace AND c.relkind IN ('v', 'm')`,
  );
  for (const view of views) {
    if (view.kind === "m")
      problems.push(
        `${view.name}: materialized views bypass row-level security`,
      );
    else if (!view.invoker)
      problems.push(`${view.name}: view does not use security_invoker`);
  }

  problems.push(...(await policyProblems(url)));
  problems.push(...(await grantProblems(url)));
  problems.push(...(await roleProblems(database)));

  // A key between two tenant tables must pair tenant_id with tenant_id.
  const keys = await query<{ name: string; source: string }>(
    url,
    `SELECT k.conname AS name, k.conrelid::regclass::text AS source
     FROM pg_constraint k
     JOIN pg_attribute s ON s.attrelid = k.conrelid AND s.attname = 'tenant_id'
     JOIN pg_attribute t ON t.attrelid = k.confrelid AND t.attname = 'tenant_id'
     WHERE k.contype = 'f'
       AND k.connamespace = 'continuityos'::regnamespace
       AND NOT EXISTS (
         SELECT FROM unnest(k.conkey, k.confkey) AS pair(source, target)
         WHERE pair.source = s.attnum AND pair.target = t.attnum
       )`,
  );
  for (const key of keys)
    problems.push(`${key.source}: foreign key ${key.name} can cross tenants`);

  const functions = await query<{ name: string }>(
    url,
    `SELECT proname AS name FROM pg_proc
     WHERE pronamespace = 'continuityos'::regnamespace AND prosecdef`,
  );
  for (const { name } of functions)
    problems.push(`${name}: function runs with its owner's privileges`);

  return problems;
}

/** Every policy on a tenant table compares the tenant, apart from the named exceptions. */
async function policyProblems(url: string): Promise<string[]> {
  const problems: string[] = [];
  const policies = await query<{
    table: string;
    name: string;
    command: string;
    roles: string[];
    qual: string | null;
    check: string | null;
    tenant_table: boolean;
  }>(
    url,
    `SELECT c.relname AS table, p.polname AS name, p.polcmd AS command,
       ARRAY(
         SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r) END
         FROM unnest(p.polroles) AS r ORDER BY 1
       )::text[] AS roles,
       pg_get_expr(p.polqual, p.polrelid) AS qual,
       pg_get_expr(p.polwithcheck, p.polrelid) AS check,
       EXISTS (
         SELECT FROM pg_attribute a
         WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
       ) AS tenant_table
     FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
     WHERE c.relnamespace = 'continuityos'::regnamespace
     ORDER BY 1, 2`,
  );
  const onlyFor = (roles: string[], role: string) =>
    roles.length === 1 && roles[0] === role;
  for (const policy of policies) {
    const key = `${policy.table}.${policy.name}`;
    const report = (problem: string) =>
      problems.push(`${policy.table}: policy ${policy.name} ${problem}`);
    if (policy.table === WORKER_ONLY) {
      if (!onlyFor(policy.roles, "continuityos_worker"))
        report("must apply to continuityos_worker only");
      continue;
    }
    if (!policy.tenant_table) continue;
    const relayCommand = RELAY_EXCEPTION.get(key);
    if (relayCommand !== undefined) {
      if (!onlyFor(policy.roles, "continuityos_relay"))
        report("must apply to continuityos_relay only");
      if (policy.command !== relayCommand) report("has the wrong command");
      continue;
    }
    if (PRE_TENANT.has(key)) {
      // SELECT only, and nothing once a tenant is set.
      if (policy.command !== "r" || !BEFORE_TENANT.test(policy.qual ?? ""))
        report("must apply only before a tenant is set");
      continue;
    }
    const compares = (expression: string | null) =>
      expression === null || TENANT_COMPARISON.test(expression);
    // An INSERT policy has only a check; every other has a condition, and maybe a check.
    const condition = policy.command === "a" ? policy.check : policy.qual;
    if (condition === null || !compares(condition) || !compares(policy.check))
      report("ignores the tenant");
    const role = SINGLE_ROLE_TENANT_POLICY[policy.table];
    if (role !== undefined && !onlyFor(policy.roles, role))
      report(`must apply to ${role} only`);
  }
  return problems;
}

/** Each runtime role's grants are exactly the reviewed list, and the ingestion invariants hold. */
async function grantProblems(url: string): Promise<string[]> {
  const problems: string[] = [];
  const actual = await query<{ grant: string }>(
    url,
    // Views, sequences and foreign tables too: a grant on any of them is a grant to review.
    `WITH acl AS (
       SELECT c.oid AS table_oid, c.relname AS tbl, NULL::text AS col, (aclexplode(c.relacl)).*
       FROM pg_class c
       WHERE c.relnamespace = 'continuityos'::regnamespace
         AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
       UNION ALL
       SELECT c.oid, c.relname, a.attname, (aclexplode(a.attacl)).*
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
       WHERE c.relnamespace = 'continuityos'::regnamespace
         AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND a.attacl IS NOT NULL
     )
     SELECT format('%s %s %s%s%s',
         CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END,
         acl.privilege_type, acl.tbl,
         coalesce('(' || string_agg(acl.col, ',' ORDER BY acl.col) || ')', ''),
         -- A role that may pass a grant on could give the relay what it must not have.
         CASE WHEN acl.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) AS grant
     FROM acl JOIN pg_class c ON c.oid = acl.table_oid
     WHERE acl.grantee <> c.relowner
     GROUP BY acl.grantee, acl.privilege_type, acl.tbl, acl.col IS NULL, acl.is_grantable`,
  );
  const granted = new Set(actual.map(({ grant }) => grant));
  const expected = new Set(EXPECTED_GRANTS);
  for (const grant of [...granted].sort())
    if (!expected.has(grant)) problems.push(`unexpected grant: ${grant}`);
  for (const grant of [...expected].sort())
    if (!granted.has(grant)) problems.push(`missing grant: ${grant}`);

  // Stated separately, through role membership and PUBLIC as well (ADR-0008, section 5).
  const invariants = await query<{ problem: string }>(
    url,
    `SELECT format('%s can change events', role) AS problem
     FROM unnest($1::text[]) AS role
     WHERE has_table_privilege(role, 'continuityos.event_inbox', 'DELETE, TRUNCATE')
       OR has_any_column_privilege(role, 'continuityos.event_inbox', 'UPDATE')
     UNION ALL
     SELECT format('%s can delete queue rows', role)
     FROM unnest($1::text[]) AS role
     WHERE role <> 'continuityos_relay'
       AND has_table_privilege(role, 'continuityos.event_outbox', 'DELETE, TRUNCATE')
     UNION ALL
     SELECT format('continuityos_relay can read %s', col)
     FROM unnest(ARRAY['data', 'envelope']) AS col
     WHERE has_column_privilege('continuityos_relay', 'continuityos.event_inbox', col, 'SELECT')
     UNION ALL
     SELECT format('continuityos_relay can %s', action)
     FROM unnest(ARRAY['INSERT']) AS action
     WHERE has_any_column_privilege('continuityos_relay', 'continuityos.event_inbox', action)
       OR has_any_column_privilege('continuityos_relay', 'continuityos.event_outbox', action)
     UNION ALL
     SELECT 'continuityos_relay can change a queue row''s tenant'
     WHERE has_any_column_privilege('continuityos_relay', 'continuityos.event_outbox', 'UPDATE')
       AND (has_column_privilege('continuityos_relay', 'continuityos.event_outbox', 'tenant_id', 'UPDATE')
         OR has_column_privilege('continuityos_relay', 'continuityos.event_outbox', 'record_id', 'UPDATE'))`,
    [RUNTIME_ROLES],
  );
  problems.push(...invariants.map(({ problem }) => problem));
  return problems;
}

/**
 * The shared role check, logged in as each runtime role with its own password (ADR-0008, section 5).
 * Switching to a role from the superuser would itself be a problem the check reports.
 */
async function roleProblems(database: CatalogDatabase): Promise<string[]> {
  const problems: string[] = [];
  const urls: [string, string][] = [
    ["continuityos_app", database.appUrl],
    ...Object.entries(database.roleUrls),
  ];
  for (const [role, roleUrl] of urls) {
    const found = await inTransaction(roleUrl, {}, async (client) => {
      const { rows } = await client.query<{ role: string; problems: string[] }>(
        "SELECT current_user AS role, continuityos.role_problems() AS problems",
      );
      const row = rows[0];
      if (row?.role !== role) return [`logged in as ${row?.role ?? "nobody"}`];
      return row.problems;
    });
    for (const problem of found) problems.push(`role ${role}: ${problem}`);
  }
  return problems;
}
