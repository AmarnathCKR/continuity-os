import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createTestApi, type TestApi, type User } from "./api.ts";

let api: TestApi;
let alice: User;
let counter = 0;
before(async () => {
  api = await createTestApi();
  alice = await api.createUser("alice");
});
after(() => api?.close());

const MISSING = "0193d5f0-1111-7abc-8def-0123456789ab";

interface Scope {
  org: string;
  projectId: string;
  systemId: string;
  environmentId: string;
  serviceId: string;
  credentialId: string;
}

/** Another system in the organization, with an environment, a linked service and a credential. */
async function addScope(org: string): Promise<Scope> {
  const n = ++counter;
  const [row] = await api.sql<Scope>(
    `WITH p AS (
       INSERT INTO projects (tenant_id, name, slug) VALUES ($1, 'P', 'p-' || $2::text) RETURNING id
     ), s AS (
       INSERT INTO systems (tenant_id, project_id, name, slug)
       SELECT $1, id, 'S', 's-' || $2::text FROM p RETURNING id
     ), e AS (
       INSERT INTO environments (tenant_id, system_id, name, kind)
       SELECT $1, id, 'e-' || $2::text, 'sandbox' FROM s RETURNING id
     ), v AS (
       INSERT INTO services (tenant_id, system_id, name) SELECT $1, id, 'v-' || $2::text FROM s RETURNING id
     ), l AS (
       INSERT INTO service_environments (tenant_id, system_id, service_id, environment_id)
       SELECT $1, s.id, v.id, e.id FROM s, v, e
     ), c AS (
       INSERT INTO agent_credentials (tenant_id, environment_id, name, token_hash, expires_at, created_by)
       SELECT $1, e.id, 'C', encode(sha256(gen_random_uuid()::text::bytea), 'hex'), now() + interval '1 day', $3
       FROM e RETURNING id
     )
     SELECT $1 AS org, p.id AS "projectId", s.id AS "systemId", e.id AS "environmentId",
       v.id AS "serviceId", c.id AS "credentialId" FROM p, s, e, v, c`,
    [org, n, alice.id],
  );
  assert.ok(row);
  return row;
}

const newScope = async () => addScope(await api.createOrganization(alice));

/** Stores an event in the form the gateway does (ADR-0007, section 4). Returns the record ID. */
async function ingest(
  scope: Scope,
  event: {
    time?: string;
    type?: string;
    correlationId?: string;
    service?: boolean;
    data?: string;
    extra?: Record<string, unknown>;
    skew?: boolean;
  } = {},
): Promise<string> {
  const id = `event-${++counter}`;
  const time = event.time ?? "2026-12-22T10:00:00Z";
  const type = event.type ?? "order.created";
  const correlationId = event.correlationId ?? "c-1";
  const envelope = {
    specversion: "1.0",
    id,
    source: "/checkout",
    type,
    time,
    correlationid: correlationId,
    tenantid: scope.org,
    projectid: scope.projectId,
    systemid: scope.systemId,
    environmentid: scope.environmentId,
    ...(event.service && { serviceid: scope.serviceId }),
    ...event.extra,
  };
  const [row] = await api.sql<{ id: string }>(
    `INSERT INTO event_inbox (tenant_id, project_id, system_id, environment_id, service_id, credential_id,
         event_id, source, type, event_time, received_at, clock_skew, correlation_id, content_hash, envelope, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7, '/checkout', $8, $9::timestamptz, '2026-12-22T10:00:01.5Z', $10,
         $11, repeat('0', 64), $12, $13::jsonb)
       RETURNING id`,
    [
      scope.org,
      scope.projectId,
      scope.systemId,
      scope.environmentId,
      event.service ? scope.serviceId : null,
      scope.credentialId,
      id,
      type,
      time,
      event.skew ?? false,
      correlationId,
      JSON.stringify(envelope),
      event.data ?? "{}",
    ],
  );
  assert.ok(row);
  return row.id;
}

const list = (org: string, params: Record<string, string> = {}, user = alice) =>
  api.send(
    user,
    "GET",
    `/organizations/${org}/events?${new URLSearchParams(params)}`,
  );
const correlations = (org: string, params: Record<string, string> = {}) =>
  api.send(
    alice,
    "GET",
    `/organizations/${org}/correlations?${new URLSearchParams(params)}`,
  );
const recordIds = (response: {
  status: number;
  body: { items: { cosrecordid: string }[] };
}) => {
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.items.map((item) => item.cosrecordid);
};

/** Follows every page, and checks that each but the last is full. */
async function readAll<T>(
  page: (cursor?: string) => Promise<{
    status: number;
    body: { items: T[]; nextCursor: string | null };
  }>,
  limit: number,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    assert.ok(items.length < 100, "the pages do not end");
    const { status, body } = await page(cursor);
    assert.equal(status, 200, JSON.stringify(body));
    if (body.nextCursor !== null) assert.equal(body.items.length, limit);
    items.push(...body.items);
    cursor = body.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

test("events are paged by time to the microsecond, then record ID, in both directions", async () => {
  const scope = await newScope();
  // Stored out of order. Three share a millisecond, and two of those the microsecond.
  const times = [
    "2026-12-22T10:00:00.000002Z",
    "2026-12-22T10:00:00.000001Z",
    "2026-12-22T12:00:00+05:30",
    "2026-12-22T10:00:00.000001Z",
    "2026-12-22T10:00:01Z",
    // In UTC this is in the year before year 1.
    "0001-01-01T00:00:00+14:00",
  ];
  const ids: string[] = [];
  for (const time of times) ids.push(await ingest(scope, { time }));
  const oldestFirst = [5, 2, 1, 3, 0, 4].map((index) => ids[index]);
  for (const [order, expected] of [
    ["asc", oldestFirst],
    ["desc", oldestFirst.toReversed()],
  ] as const)
    for (const limit of [1, 2, 50]) {
      const items = await readAll<{ cosrecordid: string }>(
        (cursor) =>
          list(scope.org, {
            order,
            limit: `${limit}`,
            ...(cursor && { cursor }),
          }),
        limit,
      );
      assert.deepEqual(
        items.map((item) => item.cosrecordid),
        expected,
        `${order} ${limit}`,
      );
    }
  assert.deepEqual(recordIds(await list(scope.org)), oldestFirst.toReversed());
});

test("each filter keeps exactly its events, and filters combine", async () => {
  const one = await newScope();
  const two = await addScope(one.org);
  const plain = await ingest(one, { time: "2026-12-22T10:00:00Z" });
  const withService = await ingest(one, {
    time: "2026-12-22T10:00:01.000001Z",
    service: true,
  });
  const typed = await ingest(one, {
    time: "2026-12-22T10:00:02Z",
    type: "order.paid",
    correlationId: "c-\u{1F600} &=",
  });
  const elsewhere = await ingest(two, { time: "2026-12-22T10:00:03Z" });
  for (const [params, expected] of [
    [{}, [elsewhere, typed, withService, plain]],
    [{ environmentId: one.environmentId }, [typed, withService, plain]],
    [
      { environmentId: one.environmentId.toUpperCase() },
      [typed, withService, plain],
    ],
    [{ systemId: two.systemId }, [elsewhere]],
    [{ serviceId: one.serviceId }, [withService]],
    [{ credentialId: two.credentialId }, [elsewhere]],
    [{ type: "order.paid" }, [typed]],
    [{ correlationId: "c-\u{1F600} &=" }, [typed]],
    [{ from: "2026-12-22T10:00:01.000001Z" }, [elsewhere, typed, withService]],
    [{ from: "2026-12-22T10:00:01.000002Z" }, [elsewhere, typed]],
    [{ to: "2026-12-22T10:00:01.000001Z" }, [plain]],
    [
      {
        from: "2026-12-22T10:00:01Z",
        to: "2026-12-22T10:00:03Z",
        environmentId: one.environmentId,
      },
      [typed, withService],
    ],
    [{ systemId: two.systemId, credentialId: one.credentialId }, []],
    [{ environmentId: MISSING }, []],
  ] as [Record<string, string>, string[]][])
    assert.deepEqual(
      recordIds(await list(one.org, params)),
      expected,
      JSON.stringify(params),
    );
});

test("an event's own time finds it, though it has nanoseconds", async () => {
  const scope = await newScope();
  const time = "2026-12-22T10:00:00.123456789Z";
  const id = await ingest(scope, { time });
  // The gateway drops the digits after microseconds; PostgreSQL would round them.
  await api.sql(
    "UPDATE event_inbox SET event_time = '2026-12-22T10:00:00.123456Z' WHERE id = $1",
    [id],
  );
  assert.deepEqual(recordIds(await list(scope.org, { from: time })), [id]);
  assert.deepEqual(recordIds(await list(scope.org, { to: time })), []);
});

test("a listed event is CloudEvents JSON without data", async () => {
  const scope = await newScope();
  const time = "2026-12-22T12:00:00.123456789+05:30";
  const id = await ingest(scope, {
    time,
    service: true,
    skew: true,
    data: '{"secret":"in-data"}',
    extra: {
      sequence: "0000000007",
      retry: true,
      attempt: 3,
      subject: "" + "<b>x</b>",
    },
  });
  const { body } = await list(scope.org);
  assert.equal(JSON.stringify(body).includes("in-data"), false);
  const { id: eventId, ...item } = body.items[0];
  assert.match(eventId, /^event-/);
  assert.deepEqual(item, {
    specversion: "1.0",
    source: "/checkout",
    type: "order.created",
    time,
    correlationid: "c-1",
    sequence: "0000000007",
    retry: true,
    attempt: 3,
    subject: "<b>x</b>",
    tenantid: scope.org,
    projectid: scope.projectId,
    systemid: scope.systemId,
    environmentid: scope.environmentId,
    serviceid: scope.serviceId,
    cosrecordid: id,
    cosreceivedtime: "2026-12-22T10:00:01.500Z",
    cosclockskew: true,
  });
});

test("one event has its data, exactly, and the credential that accepted it", async () => {
  const scope = await newScope();
  const data =
    '{"a": [1.10, 12345678901234567890, 0.00000000000000000001], "z": {"n": null}, "__proto__": {"x": 1}}';
  const id = await ingest(scope, { data });
  const response = await api.app.inject({
    method: "GET",
    url: `/api/v1/organizations/${scope.org}/events/${id}`,
    headers: { authorization: "Bearer alice" },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  // JSON.parse would round the numbers, so the text is checked, and the whole of it by PostgreSQL.
  assert.ok(response.body.includes("12345678901234567890"));
  assert.ok(response.body.includes("1.10"));
  const [same] = await api.sql<{ same: boolean }>(
    "SELECT ($1::jsonb #> '{event,data}')::text = ($2::jsonb)::text AS same",
    [response.body, data],
  );
  assert.equal(same?.same, true);
  assert.equal(response.json().credentialId, scope.credentialId);
  assert.equal(response.json().event.cosrecordid, id);
});

test("another organization's events and IDs are out of reach", async () => {
  const mine = await newScope();
  const theirs = await newScope();
  await ingest(mine);
  const foreign = await ingest(theirs);
  assert.equal((await list(mine.org)).body.items.length, 1);
  // Alice owns both organizations: the path decides, not what she may see elsewhere.
  for (const params of [
    { environmentId: theirs.environmentId },
    { systemId: theirs.systemId },
    { credentialId: theirs.credentialId },
  ] as Record<string, string>[])
    assert.deepEqual(recordIds(await list(mine.org, params)), []);
  assert.equal(
    (
      await api.send(
        alice,
        "GET",
        `/organizations/${mine.org}/events/${foreign}`,
      )
    ).status,
    404,
  );
  assert.equal(
    (
      await api.send(
        alice,
        "GET",
        `/organizations/${mine.org}/events/${MISSING}`,
      )
    ).status,
    404,
  );
});

test("a cursor is refused once altered, or with another organization, filter, order or list", async () => {
  const scope = await newScope();
  const other = await newScope();
  for (let i = 0; i < 3; i++) await ingest(scope);
  const params = { limit: "1", type: "order.created" };
  const cursor = (await list(scope.org, params)).body.nextCursor as string;
  assert.equal((await list(scope.org, { ...params, cursor })).status, 200);
  // The page size may change between pages.
  assert.equal(
    (await list(scope.org, { ...params, limit: "2", cursor })).status,
    200,
  );
  const [payload = "", signature = ""] = cursor.split(".");
  const moved = Buffer.from(
    Buffer.from(payload, "base64url")
      .toString()
      .replace("2026-12-22", "2026-12-23"),
  ).toString("base64url");
  for (const attempt of [
    list(scope.org, { ...params, cursor: `${moved}.${signature}` }),
    list(scope.org, { ...params, cursor: "x" }),
    list(other.org, { ...params, cursor }),
    list(scope.org, { limit: "1", cursor }),
    list(scope.org, { ...params, type: "order.paid", cursor }),
    list(scope.org, { ...params, environmentId: scope.environmentId, cursor }),
    list(scope.org, { ...params, from: "2026-01-01T00:00:00Z", cursor }),
    list(scope.org, { ...params, order: "asc", cursor }),
    correlations(scope.org, { cursor }),
  ]) {
    const { status, body } = await attempt;
    assert.equal(status, 400);
    assert.equal(body.error.code, "INVALID_CURSOR");
  }
});

test("a filter PostgreSQL could not use is refused, not an error", async () => {
  const { org } = await newScope();
  for (const params of [
    { from: "0000-01-01T00:00:00Z" },
    { from: "2026-02-30T00:00:00Z" },
    { to: "2026-12-22T10:00:00+23:59" },
    { to: "infinity" },
    { from: `2026-12-22T10:00:00.${"1".repeat(200)}Z` },
    { from: "2026-12-22T10:00:00.1234567890Z" },
    { correlationId: "a\0b" },
    { correlationId: "" },
    { correlationId: "x".repeat(129) },
    { type: "Order Created" },
    { serviceId: "none" },
    { limit: "101" },
    { order: "random" },
    { unknown: "1" },
  ] as Record<string, string>[])
    assert.equal((await list(org, params)).status, 400, JSON.stringify(params));
  // 128 characters outside the basic plane are 256 UTF-16 units, and an accepted correlation ID.
  assert.equal(
    (await list(org, { correlationId: "\u{1F600}".repeat(128) })).status,
    200,
  );
  assert.equal(
    (
      await list(org, {
        from: "0001-01-01T00:00:00Z",
        to: "9999-12-31T23:59:59.999999Z",
      })
    ).status,
    200,
  );
});

test("correlations are paged by their latest event, newest first", async () => {
  const one = await newScope();
  const two = await addScope(one.org);
  const foreign = await newScope();
  const summarize = async (
    scope: Scope,
    correlationId: string,
    first: string,
    last: string,
    n: number,
  ) => {
    const latest = await ingest(scope, {
      time: last,
      correlationId,
      type: "order.paid",
    });
    await api.sql(
      `INSERT INTO correlation_summaries (tenant_id, environment_id, correlation_id, first_event_time,
         last_event_time, event_count, latest_record_id, latest_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'order.paid')`,
      [scope.org, scope.environmentId, correlationId, first, last, n, latest],
    );
    return latest;
  };
  // Two differ by a microsecond, and the oldest is before year 1 in UTC.
  await summarize(
    one,
    "older",
    "2026-12-22T09:00:00Z",
    "2026-12-22T10:00:00.000001Z",
    2,
  );
  const latest = await summarize(
    one,
    "newer",
    "2026-12-22T08:00:00Z",
    "2026-12-22T10:00:00.000002Z",
    3,
  );
  await summarize(
    two,
    "newer",
    "0001-01-01T00:00:00+14:00",
    "0001-01-01T00:00:00+14:00",
    1,
  );
  await summarize(
    foreign,
    "foreign",
    "2026-12-22T10:00:00Z",
    "2026-12-22T10:00:00Z",
    1,
  );

  const items = await readAll<{ correlationId: string; environmentId: string }>(
    (cursor) =>
      correlations(one.org, { limit: "1", ...(cursor && { cursor }) }),
    1,
  );
  assert.deepEqual(
    items.map((item) => [item.correlationId, item.environmentId]),
    [
      ["newer", one.environmentId],
      ["older", one.environmentId],
      ["newer", two.environmentId],
    ],
  );
  assert.deepEqual(items[0], {
    environmentId: one.environmentId,
    correlationId: "newer",
    eventCount: 3,
    firstEventTime: "2026-12-22T08:00:00.000Z",
    lastEventTime: "2026-12-22T10:00:00.000Z",
    latestType: "order.paid",
    latestRecordId: latest,
  });
  const filtered = await correlations(one.org, {
    environmentId: two.environmentId,
  });
  assert.equal(filtered.body.items.length, 1);
  // A cursor belongs to its filter.
  const { body } = await correlations(one.org, { limit: "1" });
  assert.equal(
    (
      await correlations(one.org, {
        limit: "1",
        environmentId: one.environmentId,
        cursor: body.nextCursor,
      })
    ).status,
    400,
  );
});

test("logs and metrics hold no filter value and no event content", async () => {
  const scope = await newScope();
  const id = await ingest(scope, {
    correlationId: "private-correlation",
    data: '{"k":"private-data"}',
  });
  await list(scope.org, { correlationId: "private-correlation" });
  await api.send(alice, "GET", `/organizations/${scope.org}/events/${id}`);
  const recorded = api.rawLogs() + JSON.stringify(await api.durations());
  assert.ok(recorded.includes("/events"));
  for (const secret of ["private-correlation", "private-data"])
    assert.equal(recorded.includes(secret), false, secret);
});
