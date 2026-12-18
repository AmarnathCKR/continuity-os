import { query } from "./harness.ts";

// The only tables without tenant_id. Adding one is a security decision, not a convenience.
const TENANT_ROOT = "organizations";
const WITHOUT_TENANT = new Set([
  TENANT_ROOT,
  "users",
  "user_idempotency_keys",
  "schema_migrations",
]);
const NOT_FOR_RUNTIME = "schema_migrations";

/** Compares every table with the isolation rules in ADR-0004. Returns one line per problem. */
export async function findIsolationProblems(url: string): Promise<string[]> {
  const problems: string[] = [];

  const tables = await query<{
    name: string;
    owner: string;
    enabled: boolean;
    forced: boolean;
    tenant_column: boolean;
    tenant_nullable: boolean | null;
    unsafe_policies: string[];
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
        SELECT p.polname::text FROM pg_policy p
        WHERE p.polrelid = c.oid
          AND (
            coalesce(pg_get_expr(p.polqual, p.polrelid), '') NOT LIKE '%current_tenant_id()%'
              AND p.polcmd <> 'a'
            OR p.polcmd = 'a'
              AND pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE '%current_tenant_id()%'
            OR p.polwithcheck IS NOT NULL
              AND pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE '%current_tenant_id()%'
          )
      ) AS unsafe_policies,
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
    } else {
      if (table.tenant_nullable) report("tenant_id can be null");
      for (const policy of table.unsafe_policies)
        report(`policy ${policy} ignores the tenant`);
    }
  }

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
