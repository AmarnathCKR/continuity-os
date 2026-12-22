# ingestion-gateway

Two Go programs: the gateway accepts events from producers, and the [relay](#relay) publishes them to Kafka
([ADR-0007](../../docs/adr/0007-ingestion-architecture-and-delivery.md),
[ADR-0008](../../docs/adr/0008-agent-credentials-and-ingestion-security.md),
[ADR-0009](../../docs/adr/0009-failed-authentication-limit.md)).

_Status: Milestone 2, tasks 05 and 09. Events are accepted, stored and published to Kafka. The
[event worker](../event-worker/README.md) reads the stream._

## Running it

```sh
make migrate   # the gateway needs migration 0007
make gateway   # builds bin/gateway and listens on 127.0.0.1:8090
```

`make gateway` passes only the settings listed in
[`internal/config/settings.json`](internal/config/settings.json) from `.env`. The gateway has its own
connection pool, sized by `INGEST_DB_POOL_MAX` (10).

| Route | Answer |
|---|---|
| `POST /ingest/v1/events` | 200 with one status per event ([ADR-0006, section 8](../../docs/adr/0006-event-envelope.md#8-response)), or an error for the whole request |
| `GET /health/live` | 200 while the process runs |
| `GET /health/ready` | 200 when PostgreSQL answers, otherwise 503 `UNAVAILABLE`. One ping answers every check for a second |

Health checks do not count against the per-address limit, so a producer flooding from the same address
cannot make the gateway look down.

## Startup checks

The gateway refuses to start, and names the reason, when:

- a setting meant for another process is in its environment:
  - another role's database URL or password, such as `DATABASE_URL` or `POSTGRES_PASSWORD`;
  - another secret from `.env`, such as `OIDC_CLIENT_SECRET`;
  - any `PG*` variable that pgx would read in place of what the URL leaves out, such as `PGPASSWORD`.

  The full list is `secrets` in [`settings.go`](../internal/platform/settings/settings.go), which every Go
  program shares;
- a setting is missing or invalid. `INGEST_HOST` must be a loopback address: agent tokens are bearer
  tokens and the gateway serves plain HTTP;
- two limits contradict each other: an event limit above the batch limit, or a per-minute limit smaller
  than one full batch, which would refuse full batches for good;
- `INGEST_DATABASE_URL` sets `default_query_exec_mode=simple_protocol`, which writes parameters, such as
  token hashes, into query text;
- the session is not logged in as `continuityos_ingest` and using that role;
- `continuityos.role_problems()` finds anything, such as a superuser, `BYPASSRLS`, ownership of
  ContinuityOS objects, or membership in another role;
- the effective `log_parameter_max_length` or `log_parameter_max_length_on_error` is not 0. Token
  hashes are bound parameters, and these keep them out of PostgreSQL's statement logs. `make
  db-bootstrap` sets both for the role; the gateway reads them and never changes them.

The same session checks run on every new pooled connection. A role or setting changed while the gateway
runs is refused when it reaches a new connection: requests get 503, and the log says
`"db_error":"unsafe session"`.

## Request handling

Requests follow [ADR-0007, section 3](../../docs/adr/0007-ingestion-architecture-and-delivery.md#3-request-handling).

1. **Per-address limit:** `INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE` (600) on every route but the health
   checks, keyed by the socket address. `X-Forwarded-For` is ignored. An IPv6 /64 counts as one
   address, and so does all of 127.0.0.0/8.
2. **HTTP limits:**
   - 16 KiB of request line and headers (431), a 5-second header timeout;
   - at most four open connections per request slot. A connection beyond that closes the oldest one that
     is not serving a request, so connections that send nothing cannot keep anyone out;
   - `INGEST_MAX_CONCURRENT_REQUESTS` (64), beyond which requests get 503;
   - `application/json`, optionally with `charset=utf-8`, and no content encoding but `identity` (415);
   - a `Content-Length` header (411) of at most `INGEST_MAX_BATCH_BYTES` (413).
3. **Token format,** then `INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE` (60), which bounds credential
   lookups ([ADR-0009](../../docs/adr/0009-failed-authentication-limit.md)):
   - a missing or malformed token gets 401 without a lookup and uses none of the limit;
   - a token that failed in the last minute gets 401 from memory, without a lookup or a charge, and is
     logged with the first failure's credential;
   - a token that matched an active credential in the last minute skips the limit, until it fails.

   A unit is held during each lookup and returned when it succeeds or the database fails, but not when
   the client hangs up. A new producer that opens with more than 60 parallel requests before any has
   finished can therefore get 429 for some of them.
4. **Credential lookup** by the token's SHA-256 hash, without a lock. Unknown, revoked and expired
   credentials, and those without `events:write`, get 401.

5. **Credential, organization and gateway limits** ([below](#limits)), then the body, through a reader
   capped at its declared length and bound to the request's timeout. A body shorter than declared gets
   400, and one that stalls gets 503.
6. **Validation** of every event ([below](#envelope-validator)), against the credential's scope. The scope
   is read first, in a transaction of its own, so no transaction is open while validating.
7. **Write transaction** ([below](#write-transaction)).
8. **Response:** one item per event, in request order.

A body is never read unless the request is authenticated and within its byte limits: a request refused
earlier, or by the next step before it reads the body, is answered at once, gets no `100 Continue`, and
has its connection closed instead of drained. Reading the body is bounded by the request's timeout.

Limits and the memories of recent tokens are per gateway instance, and each tracks at most 10,000 keys.
A full memory of failures evicts one at random; a full memory of matches grants no new exemption.

## Limits

[ADR-0008, section 3](../../docs/adr/0008-agent-credentials-and-ingestion-security.md#3-limits). A request
over any of them is refused whole, with 429 and `Retry-After`.

| Setting | Default | Counts, per minute |
|---|---|---|
| `INGEST_RATE_LIMIT_PER_MINUTE` | 600 | Events of one credential |
| `INGEST_BYTES_PER_MINUTE` | 16 MiB | Body bytes of one credential |
| `TENANT_INGEST_RATE_PER_MINUTE` | 1,800 | Events of one organization |
| `TENANT_INGEST_BYTES_PER_MINUTE` | 32 MiB | Body bytes of one organization |
| `INGEST_GLOBAL_BYTES_PER_MINUTE` | 64 MiB | Body bytes of the whole gateway |

- **Concurrent requests:** one organization may have a quarter of `INGEST_MAX_CONCURRENT_REQUESTS` running
  at once, 16 by default. More get 429 before their body is read
  ([ADR-0012](../../docs/adr/0012-concurrent-requests-per-organization.md)).
- **Keys:** only the IDs of a verified credential and its organization, so unknown tokens never touch
  them.
- **Bytes** are taken from `Content-Length` before the body is read. They stay counted once reading
  starts, whatever happens next.
- **Events** can only be counted once the body is parsed, so they are taken after validation and before
  anything is written. A request is refused before its body is read if either event limit is already used
  up. Accepted, duplicate and rejected events all count.
- **Fair share:** once more than 75% of the gateway's bytes are used, an organization that already sent
  more than its share in the last minute is refused. The share is the gateway's limit divided by one more
  than the number of organizations active in the last minute, so there is room for a newcomer. An
  organization that is alone is not held to a share
  ([ADR-0011](../../docs/adr/0011-fair-share-newcomer.md)).

`INGEST_MAX_EVENT_BYTES` (256 KiB), `INGEST_MAX_BATCH_EVENTS` (100), `INGEST_MAX_BATCH_BYTES` (1 MiB) and
`INGEST_ALLOWED_CLOCK_SKEW_SECONDS` (300) bound each request
([ADR-0006](../../docs/adr/0006-event-envelope.md)).

### Memory budget

Requests in flight are the gateway's largest use of memory. Each holds about 4 times its body, plus up to
20 times the event it is validating:

`INGEST_MAX_CONCURRENT_REQUESTS × (4 × INGEST_MAX_BATCH_BYTES + 20 × INGEST_MAX_EVENT_BYTES)`

With the defaults that is 576 MiB, if 64 requests of the worst shape arrive at once. It counts what is
allocated, so Go's garbage collector normally keeps less in use. The gateway logs the figure at startup as
`memory_budget_mib`. To fit a smaller machine, lower the three settings.

## Write transaction

[ADR-0008, section 2](../../docs/adr/0008-agent-credentials-and-ingestion-security.md#2-authenticating-a-request),
in [`internal/database/write.go`](internal/database/write.go). It is skipped when no event is valid.

1. Take the credential's advisory lock, shared, then read the credential again. Revoked or expired since
   the first lookup: 401.
2. Set the organization from the credential. An inactive environment, system or project: 403
   `SCOPE_INACTIVE`. An event whose service is no longer linked is rejected alone, with
   `UNKNOWN_SERVICE`.
3. Insert the events with `ON CONFLICT DO NOTHING`, always in the same order of identity, so batches that
   share events wait for each other instead of deadlocking.
4. For identities already stored, compare the content hash: `duplicate`, or `EVENT_ID_CONFLICT`.
5. Queue the new events for the relay, and commit.

The control API takes the same lock exclusively to revoke a credential. So a revocation waits for batches
already writing, later batches wait for it and then get 401, and nothing is stored with the credential
after the revocation commits.

A failure or a timeout answers 503 and stores nothing. The one exception is a connection lost during the
commit itself: the events may be stored, and a retry then reports them as `duplicate`.

## Envelope validator

[`internal/envelope`](internal/envelope) validates request bodies against
[ADR-0006](../../docs/adr/0006-event-envelope.md). It mirrors the TypeScript validator in
[`packages/event-schema`](../../packages/event-schema), whose README states the rules both follow, and has
no dependency: its JSON tokenizer is our own ([ADR-0010](../../docs/adr/0010-gateway-json-tokenizer.md)).

- **Bounded work:** each event's size is measured before anything is built for it, nothing deeper than
  the depth limit is kept, and a tree is allocated once. Validating an event near the size limit allocates
  at most about 20 times its size, whatever its shape (17.7 measured, 19.4 under the race detector). An
  event nested 100,000 deep is rejected alone.
- **Fails closed:** `ValidateRequest` refuses to run with a scope that is not canonical UUIDs, limits
  that are zero or too large, or no receipt time.
- **Held to the TypeScript validator by:**
  - the shared fixtures and content-hash vectors, read from `packages/event-schema`;
  - a differential test that runs both validators over 6,000 requests, with four contexts, and compares
    every result, including whole-request messages;
  - fuzz tests, one of which checks that the tokenizer accepts exactly what `encoding/json` accepts. CI
    runs only their seeds; run them longer by hand before changing the parser.
- **Always run:** `make go-check` runs this package without Go's test cache, because its tests read files
  outside the Go module, which the cache cannot see change.

```sh
cd services/ingestion-gateway
go test -run '^$' -fuzz FuzzValidateRequest -fuzztime 60s ./internal/envelope/
```

## Errors

Whole-request failures use the standard envelope,
`{"error": {"code", "message", "requestId"}}`, with the codes of ADR-0007 section 3, plus `NOT_FOUND`,
`METHOD_NOT_ALLOWED` and `INTERNAL_ERROR`. A 429 has `Retry-After`. A client's `X-Request-ID` is kept
only if it is a UUID.

## Logs

One JSON line per request with the request ID, route, status, duration, error and cause codes, a safe
`db_error` (an SQLSTATE, a kind, or `unsafe session`) for database failures, and the credential and
organization IDs once known. Headers, the path as sent, bodies, tokens and token hashes are never logged.

## Metrics

OpenTelemetry instruments, with the names of
[the specification, section 17.1](../../PROJECT_SPEC.md#171-required-metrics). Nothing is exported yet;
tests read them in memory.

| Metric | Attributes |
|---|---|
| `continuity_ingest_requests_total` | `result`: `ok` or the error code. `cause`: the log's cause code, such as the limit that refused the request |
| `continuity_ingest_request_duration_seconds` | `result` |
| `continuity_ingest_events_total` | `status`: `accepted`, `duplicate` or `rejected`. `code`: the rejection code |
| `continuity_ingest_event_bytes` | none |

The specification also lists environment and service labels. They are left out: every organization creates
its own, so their number has no bound. Attributes never hold an ID, a path or anything a producer sent.

## Relay

`cmd/relay` drains `event_outbox` into the topic `continuity.events.v1`
([ADR-0007, section 5](../../docs/adr/0007-ingestion-architecture-and-delivery.md#5-relay)). It has no network
listener, and its database role can read events' attributes but never their `data`.

```sh
make events-up   # Kafka and its topics
make relay
```

- **At least once:** a row leaves the queue only after Kafka has confirmed its message on every in-sync replica. A crash
  in between publishes the event again, so consumers must ignore repeats.
- **One at a time:** the active relay holds a PostgreSQL advisory lock. Others stand by and take over within about a
  second. The lock and every claim share one database connection, so a relay that loses its connection loses both.
- **Kafka or the network is down:** nothing counts against the events, and none is parked, however long it lasts. The
  relay tries again after 0.5 seconds, then less often, up to every 10 seconds. Ingestion is not affected.
- **An event that cannot be published,** such as one Kafka finds too large, is tried `RELAY_MAX_ATTEMPTS` times and then
  parked: it is skipped until an operator unparks it
  ([runbook](../../docs/runbooks/local-stack.md#event-stream)). Kafka refuses a whole batch for one such event, so
  each refused message is sent again alone before it is blamed.
- **Message:** a CloudEvent without `data`, with the key `tenant:correlation`, so the events of one business transaction
  stay on one partition. `time` is the stored UTC value. Consumers read the body from PostgreSQL.
- **Startup:** it refuses to start with another program's secrets, as another role, without the role's
  `transaction_timeout`, or with a Kafka broker that is not on this machine: the local broker has no authentication. Every later
  connection is checked too, because brokers tell clients which addresses to use.
- **Shutdown:** it finishes the claim in progress first.

| Setting | Default | Meaning |
|---|---|---|
| `RELAY_BATCH_SIZE` | 100 | Rows claimed at once |
| `RELAY_POLL_INTERVAL_MS` | 200 | Wait between claims when the queue is short |
| `RELAY_PRODUCE_TIMEOUT_MS` | 5000 | How long one claim waits for Kafka |
| `RELAY_MAX_ATTEMPTS` | 5 | Failures of its own after which an event is parked |

| Metric | Meaning |
|---|---|
| `continuity_outbox_waiting_events`, `continuity_outbox_oldest_event_age_seconds` | The backlog |
| `continuity_outbox_parked_events` | Events an operator must look at |
| `continuity_outbox_events_total` | Results: `published`, `failed` or `parked` |

Only the active relay reports the first three, every 10 seconds. The log names an event that failed by its record ID and
a reason code. The producer's IDs and text are never logged.

## Shutting down

On `SIGINT` or `SIGTERM` the gateway stops accepting connections and lets requests in flight finish.
Any still running after `INGEST_REQUEST_TIMEOUT_MS` plus 2 seconds are closed, and the gateway exits
with an error that says so.

## Tests

| Command | Runs |
|---|---|
| `make go-check` (part of `make check`) | `gofmt`, `go vet`, unit tests with `-race` |
| `make test-integration` | Also the Go tests tagged `integration`, against new migrated databases. The relay's tests use a broker in memory |
| `make test-events` | The relay against the real Kafka. Needs `make infra-up` and `make events-up`; CI does not run it |

Integration tests fail rather than skip without their database. `make test-integration` creates it with
the control API's migrations, sets `TEST_*_DATABASE_URL`, and drops it afterwards.
