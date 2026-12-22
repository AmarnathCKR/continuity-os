# ingestion-gateway

The Go service that accepts events from producers
([ADR-0007](../../docs/adr/0007-ingestion-architecture-and-delivery.md),
[ADR-0008](../../docs/adr/0008-agent-credentials-and-ingestion-security.md),
[ADR-0009](../../docs/adr/0009-failed-authentication-limit.md)).

_Status: Milestone 2, tasks 05a and 05b. The gateway starts, checks its database role, and authenticates
agent tokens, and the envelope validator is ready. Task 05c adds the ingestion route,
`POST /ingest/v1/events`, with the credential limits, the write transaction and OpenTelemetry metrics.
Until then the route answers 404._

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

  The full list is `Forbidden` in [`internal/config/config.go`](internal/config/config.go);
- a setting is missing or invalid. `INGEST_HOST` must be a loopback address: agent tokens are bearer
  tokens and the gateway serves plain HTTP;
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
Task 05a implements steps 1 to 4:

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

A body is never read unless the request is authenticated and the next step reads it: a request refused
earlier, or by the next step before it reads the body, is answered at once, gets no `100 Continue`, and
has its connection closed instead of drained. Reading the body is bounded by the request's timeout.

Limits and the memories of recent tokens are per gateway instance, and each tracks at most 10,000 keys.
A full memory of failures evicts one at random; a full memory of matches grants no new exemption.

## Envelope validator

[`internal/envelope`](internal/envelope) validates request bodies against
[ADR-0006](../../docs/adr/0006-event-envelope.md). It mirrors the TypeScript validator in
[`packages/event-schema`](../../packages/event-schema), whose README states the rules both follow, and has
no dependency: its JSON tokenizer is our own ([ADR-0010](../../docs/adr/0010-gateway-json-tokenizer.md)).

- **Bounded work:** each event's size is measured before anything is built for it, nothing deeper than
  the depth limit is kept, and a tree is allocated once. Validating an event near the size limit allocates
  at most about 20 times its size, whatever its shape (16.7 measured, 18.4 under the race detector). An
  event nested 100,000 deep is rejected alone.
- **Fails closed:** `ValidateRequest` refuses to run with a scope that is not canonical UUIDs, limits
  that are zero or too large, or no receipt time.
- **Held to the TypeScript validator by:**
  - the shared fixtures and content-hash vectors, read from `packages/event-schema`;
  - a differential test that runs both validators over 6,000 requests, with four contexts, and compares
    every result, including whole-request messages;
  - fuzz tests, one of which checks that the tokenizer accepts exactly what `encoding/json` accepts. CI
    runs only their seeds; run them longer by hand before changing the parser.
- **Always run:** `make go-check` runs this package, and `internal/config`, without Go's test cache,
  because their tests read files outside the Go module, which the cache cannot see change.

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

## Shutting down

On `SIGINT` or `SIGTERM` the gateway stops accepting connections and lets requests in flight finish.
Any still running after `INGEST_REQUEST_TIMEOUT_MS` plus 2 seconds are closed, and the gateway exits
with an error that says so.

## Tests

| Command | Runs |
|---|---|
| `make go-check` (part of `make check`) | `gofmt`, `go vet`, unit tests with `-race` |
| `make test-integration` | Also the Go tests tagged `integration`, against a new migrated database |

Integration tests fail rather than skip without their database. `make test-integration` creates it with
the control API's migrations, sets `TEST_*_DATABASE_URL`, and drops it afterwards.
