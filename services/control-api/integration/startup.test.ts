import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { after, before, type TestContext, test } from "node:test";
import { migrate } from "../scripts/migrations.ts";
import { loadConfig } from "../src/config.ts";
import { TenantDatabase } from "../src/database.ts";
import { AppError } from "../src/errors.ts";
import { createTestApp, TEST_ENV } from "../src/testing.ts";
import { createTestDatabase, query, type TestDatabase } from "./harness.ts";
import { findIsolationProblems } from "./isolation-catalog.ts";

let database: TestDatabase;
before(async () => {
  database = await createTestDatabase();
});
after(() => database?.drop());

/** Starts the real process and returns its output once it stops or reports that it is listening. */
async function start(t: TestContext, url: string, port: number) {
  const child = spawn(process.execPath, ["src/main.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...TEST_ENV, DATABASE_URL: url, CONTROL_API_PORT: String(port) },
  });
  t.after(() => child.kill("SIGKILL"));
  let output = "";
  return new Promise<{
    output: string;
    code: number | null;
    stop: () => Promise<number | null>;
  }>((resolve) => {
    const exited = new Promise<number | null>((done) =>
      child.once("exit", (code) => done(code)),
    );
    const collect = (chunk: Buffer) => {
      output += chunk;
      if (output.includes("Server listening"))
        resolve({
          output,
          code: null,
          stop: () => {
            child.kill("SIGTERM");
            return exited;
          },
        });
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    exited.then((code) => resolve({ output, code, stop: () => exited }));
  });
}

test("the API starts with the runtime role and reports readiness", async (t) => {
  const port = 20_000 + (process.pid % 20_000);
  const api = await start(t, database.appUrl, port);
  assert.equal(api.code, null, api.output);
  const ready = await fetch(`http://127.0.0.1:${port}/api/v1/health/ready`);
  assert.equal(ready.status, 200);
  assert.equal(await api.stop(), 0);
});

test("the API refuses every role that could bypass isolation", async (t) => {
  const suffix = randomBytes(4).toString("hex");
  const roles = {
    [`test_bypass_${suffix}`]: "BYPASSRLS",
    [`test_member_${suffix}`]: "IN ROLE continuityos_migrator",
    // NOINHERIT still allows SET ROLE.
    [`test_noinherit_${suffix}`]: "NOINHERIT IN ROLE continuityos_migrator",
    // Another role's privileges, though neither role is privileged itself.
    [`test_reader_${suffix}`]: "IN ROLE pg_read_all_data",
    [`test_relay_${suffix}`]: "IN ROLE continuityos_relay",
    // Can read every tenant's data by streaming the database.
    [`test_replication_${suffix}`]: "REPLICATION",
    // Logs in as itself and switches to the runtime role: only the login role shows it.
    [`test_switch_${suffix}`]: "IN ROLE continuityos_app",
  };
  const urls = [database.adminUrl, database.migratorUrl];
  try {
    for (const [name, options] of Object.entries(roles)) {
      await query(
        database.adminUrl,
        `CREATE ROLE ${name} LOGIN PASSWORD '${suffix}' ${options};
         GRANT CONNECT ON DATABASE ${new URL(database.adminUrl).pathname.slice(1)} TO ${name};`,
      );
      const url = new URL(database.appUrl);
      url.username = name;
      url.password = suffix;
      urls.push(url.href);
    }
    await query(
      database.adminUrl,
      `ALTER ROLE test_switch_${suffix} SET role = 'continuityos_app'`,
    );
    for (const url of urls) {
      const { code, output } = await start(t, url, 8080);
      const role = new URL(url).username;
      assert.equal(code, 1, role);
      assert.match(output, /can bypass tenant isolation/, role);
      assert.ok(!output.includes(new URL(url).password), "password printed");
    }
  } finally {
    for (const name of Object.keys(roles)) {
      await query(
        database.adminUrl,
        `DROP OWNED BY ${name}; DROP ROLE ${name};`,
      );
    }
  }
});

test("an unreachable database or wrong password stops startup safely", async (t) => {
  const unreachable = new URL(database.appUrl);
  unreachable.port = "1";
  const wrong = new URL(database.appUrl);
  wrong.password = "wrong-password-value";
  for (const url of [unreachable, wrong]) {
    const { code, output } = await start(t, url.href, 8080);
    assert.equal(code, 1);
    assert.match(
      output,
      /Cannot check the database role \((ECONNREFUSED|28P01)\)/,
    );
    assert.ok(!output.includes(url.password));
  }
});

test("readiness fails while the database is unreachable", async (t) => {
  const url = new URL(database.appUrl);
  url.port = "1";
  const offline = database.open({ DATABASE_URL: url.href });
  const { app, close } = await createTestApp({}, undefined, {
    checkReadiness: () => offline.ping(),
  });
  t.after(async () => {
    await close();
    await offline.close();
  });
  const response = await app.inject("/api/v1/health/ready");
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().error.code, "SERVICE_UNAVAILABLE");
});

test("a lost connection is replaced without stopping the process", async (t) => {
  const tenants = database.open();
  t.after(() => tenants.close());
  await tenants.ping();
  await query(
    database.adminUrl,
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND application_name = 'control-api'`,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  await tenants.ping();
});

test("pool metrics show used, idle and waiting connections", async (t) => {
  const { telemetry, close, metricValues } = await createTestApp();
  const tenants = new TenantDatabase(
    loadConfig({
      ...TEST_ENV,
      DATABASE_URL: database.appUrl,
      DB_POOL_MAX: "1",
    }),
    { meter: telemetry.meter, onIdleError: () => {} },
  );
  t.after(async () => {
    await tenants.close();
    await close();
  });
  const userId = "0193d5f0-1111-7abc-8def-0123456789ab";
  const read = async () => {
    const values = await metricValues();
    return {
      used: values["db.client.connection.count/used"],
      idle: values["db.client.connection.count/idle"],
      waiting: values["db.client.connection.pending_requests"],
    };
  };
  let waiting: Promise<unknown> | undefined;
  await tenants.withUser({ userId }, async () => {
    waiting = tenants.ping();
    assert.deepEqual(await read(), { used: 1, idle: 0, waiting: 1 });
  });
  await waiting;
  assert.deepEqual(await read(), { used: 0, idle: 1, waiting: 0 });
});

test("migrations can be undone and applied again", async () => {
  const objects = () =>
    query<{ name: string }>(
      database.adminUrl,
      `SELECT relname AS name FROM pg_class
       WHERE relnamespace = 'continuityos'::regnamespace AND relkind = 'r'
       UNION ALL
       SELECT proname FROM pg_proc WHERE pronamespace = 'continuityos'::regnamespace
       ORDER BY name`,
    );
  const original = await objects();
  const undone = await migrate(database.migratorUrl, "down", 1_000);
  assert.ok(undone.length > 0);
  assert.deepEqual(await objects(), [{ name: "schema_migrations" }]);
  assert.equal(
    (await migrate(database.migratorUrl, "up")).length,
    undone.length,
  );
  assert.deepEqual(await objects(), original);
  // Grants and policies too: a down migration must not leave any behind for the next up.
  assert.deepEqual(await findIsolationProblems(database), []);
  assert.deepEqual(await migrate(database.migratorUrl, "up"), []);
});

test("migrations refuse to run as the superuser or the runtime role", async () => {
  await assert.rejects(migrate(database.adminUrl, "up"), /privileged/);
  await assert.rejects(migrate(database.appUrl, "up"), /permission denied/);
});

test("a constraint violation is an unexpected error, not a retryable one", async (t) => {
  const tenants = database.open();
  t.after(() => tenants.close());
  const id = "0193d5f0-1111-7abc-8def-0123456789ab";
  await assert.rejects(
    tenants.withTenant({ tenantId: id, userId: id }, (tx) =>
      tx
        .insertInto("organizations")
        .values({ id, name: "", slug: "x" })
        .execute(),
    ),
    (error) => !(error instanceof AppError),
  );
});
