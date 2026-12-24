# Milestone 2 plan: event ingestion

Status: complete. The gate below was met on 2026-12-21, and tasks 01 to 12 are done. `make test-e2e`
runs the outcome below across the whole local stack.

**Outcome:** a sample application sends events through the TypeScript SDK with a revocable agent
credential. Retries never create duplicates, and members see each business transaction's events as a
timeline in the console. Exit criteria are in section 25 of the [specification](../../PROJECT_SPEC.md).

Covers EVT-001 to EVT-006, EVT-008, EVT-009, part of EVT-007 (schemas published, `dataschema` recorded),
and IAM-006. Design and
[specification differences](../architecture/event-ingestion.md#differences-from-the-specification) are
documented separately.

## Not included

- Contracts, invariant evaluation and incidents (Milestone 3)
- Enforcing per-type schemas for `data` (the rest of EVT-007)
- CDC adapters (EVT-010), gRPC ingestion and the Go agent
- A retention job for events, processed messages or idempotency keys
- Quarantining events sent with a leaked credential
- Rate limits shared across several gateway instances, and backpressure from the outbox
- Authentication on the local Kafka broker, and detecting moved consumer offsets
- A free-space guard for PostgreSQL, and a limit on organizations per user
- An offline buffer in the SDK
- The observability stack, dashboards and alerts
- Production environments
- Milestone 1 follow-ups: the sign-in rate limit, invitation previews and Safari

## Gate before application code

- [x] [ADR-0006](../adr/0006-event-envelope.md), [ADR-0007](../adr/0007-ingestion-architecture-and-delivery.md)
  and [ADR-0008](../adr/0008-agent-credentials-and-ingestion-security.md) accepted by the repository owner (2026-12-21)
- [x] [Ingestion architecture](../architecture/event-ingestion.md) approved (2026-12-21)
- [x] Tasks and acceptance criteria below approved (2026-12-21; revised the same day after review)
- [x] Local-only, zero-cost development confirmed

## Tasks

Each task is one branch (`feat/m2-NN-…`) and one pull request. Every task must also pass `make check`.

| ID | Task | Size | Needs |
|---|---|---|---|
| 01 | Architecture decisions | S | – |
| 02 | Envelope package: JSON Schema, fixtures, TypeScript validator | M | 01 |
| 03 | Agent credentials in the control API | M | 01 |
| 04 | Event tables, database roles and bootstrap | M | 03 |
| 05 | Go ingestion gateway | L | 02, 04 |
| 06 | Events and correlations read API | M | 04 |
| 07 | TypeScript SDK | M | 02, 05 |
| 08 | Sample-commerce simulator | S | 07 |
| 09 | Kafka and the outbox relay | M | 05 |
| 10 | Event worker: deduplication, correlation summaries, dead letters, replay | L | 09 |
| 11 | Console: agent credentials and event explorer | L | 03, 06 |
| 12 | End-to-end journey, seed data and documentation | M | 08, 10, 11 |

### 01. Architecture decisions

- ADR-0006 to ADR-0008 cover the envelope, delivery guarantees, credentials, limits and database roles.
- The security and code reviews of the drafts are resolved in them.
- The repository owner has accepted all three.

### 02. Envelope package

Areas: `packages/event-schema`.

- **Contract:** the JSON Schemas for the event, the request and the response are the contract.
- **Fixtures:** each fixture states its expected status and code. Together they cover:
  - every attribute rule and every JSON rule;
  - astral characters in length limits, offsets such as `+05:30`, lowercase `t` and `z`, and second `60`;
  - non-canonical UUIDs;
  - the `payload` alias and both body fields together.
- **Hash vectors:** shared content-hash test vectors.
- **TypeScript validator:** it matches every fixture, including the code. Task 05 holds the Go validator
  to the same fixtures.
- **Event schemas:** schemas for the sample-commerce events are published and not enforced.

### 03. Agent credentials

Areas: control API migration, permissions, routes, audit, OpenAPI, API client, secret scanning.

- **Secrets:** neither the token nor its hash appears in the database (apart from the hash column), logs,
  audit records, idempotency replays or responses.
- **Scope:** a credential for another organization's environment, or for a service not linked to the
  environment, returns 404. One under an archived project or system returns 409.
- **Permissions:** every role is tested against `credentials:manage`.
- **Revocation:** it is audited. Revoking an expired credential works; revoking a revoked one changes
  nothing.
- **Race:** parallel creates at 19 active credentials give exactly 20.
- **Lock key:** the migration adds `continuityos.agent_credential_lock_key`, and revocation takes its
  advisory lock.

### 04. Event tables, database roles and bootstrap

Areas: migrations, `infrastructure/compose/postgres`, `compose.yaml`, `create-env.ts`, catalog test.

- **Tables:** they match ADR-0007 section 4, including the composite foreign keys to credentials and
  linked services.
- **Catalog test:**
  - it checks every role's grants;
  - no role can update or delete events, and only the relay can delete queue rows;
  - the relay cannot read `data`;
  - it allows exactly one cross-tenant exception, the relay's.
- **Shared role check:** each new role passes a role-property check that the catalog test runs and the
  Go programs reuse in tasks 05, 09 and 10.
- **Ingest role and credentials:**
  - The ingest role sees a credential only by its hash, and none once a tenant is set.
  - The catalog test asserts that the credential tenant policy is `TO continuityos_app`.
  - Bootstrap stops the ingest role's statement logs from recording bound parameters.
- **`consumer_attempts`:** it has forced row-level security with a worker-only policy, and is listed as a
  table without a tenant.
- **Existing setups:** `make db-bootstrap` and `make setup` update existing local volumes and `.env` files
  without losing data. Compose passes the new passwords to PostgreSQL.
- **Migrations:** each is tested down and up.

### 05. Go ingestion gateway

Areas: `go.work`, `services/ingestion-gateway` (`cmd/gateway`), `Makefile`, `make doctor`, CI.

- **Request handling:**
  - Requests are handled in the order of ADR-0007 section 3.
  - Every whole-request status has a test.
  - A database outage gives 503, never acceptance.
- **Per-event status:** accepted, duplicate, or rejected with a code. Nothing is dropped. Repeats within
  one request follow ADR-0006 section 5.
- **Batch isolation:** an event with `\u0000`, a lone surrogate or `1e-100000` is rejected alone while the
  rest of its batch commits.
- **Fuzz test:** anything the gateway accepts is stored by PostgreSQL.
- **Limits:**
  - Every limit in ADR-0008 section 3 refuses at its threshold.
  - Random tokens cannot touch credential buckets.
  - Two flooding organizations cannot refuse a third.
  - A producer with a wrong token cannot lock out a valid one at the same address
    ([ADR-0009](../adr/0009-failed-authentication-limit.md)).
  - A request without `Content-Length` gets 411, and an unauthenticated body is never read.
- **Races:**
  - Parallel sends of one identity give one row.
  - A batch holding the shared lock makes a revocation, through the control API's own code, wait. No
    event commits after the revocation commits.
  - A revocation during continuous ingestion commits, and blocks every later batch.
- **Settings:** the gateway refuses to start with another role's database URL in its environment.
- **Checks:** `go test -race` and `go vet` run in CI. No known test token or hash appears in logs.
- **Size:** split into three pull requests, each reviewed on its own:
  - **05a:** skeleton, configuration, startup checks and authentication (merged in #21);
  - **05b:** the Go envelope validator, a package with no route (merged in #22). It matches every shared fixture and hash
    vector, and a fuzz test and a differential test against the TypeScript validator check it
    ([ADR-0010](../adr/0010-gateway-json-tokenizer.md));
  - **05c:** the ingestion route (merged in #23), with credential, organization and gateway limits, the write
    transaction, the races, the storage fuzz test and metrics.
- **Risk:** highest security exposure in the milestone. Go must be installed first.

### 06. Events and correlations read API

- **Lists:** they filter by environment, system, service, accepting credential, type, correlation ID and
  time. Order is as in ADR-0008 section 6. They omit `data`.
- **Event detail:** it shows the accepting credential.
- **Cursors:** cursors that are altered, or reused with another organization or filter, return 400.
- **Isolation and permissions:** the route test requires a cross-tenant case for every new route. A viewer
  gets 403.
- **Indexes:** the existing ones serve every filter. With 400,000 events, each took under 1.5 ms (measured
  on 2026-12-22).
- **Console notice:** it changes to say operator and engineer are identical, in this task, because this
  is when viewers stop being identical to them.

### 07. TypeScript SDK

Areas: `agents/typescript-sdk`.

- **Basics:** no runtime dependencies. UUIDv7 event IDs. A bounded buffer refuses new events when full.
- **Retries:**
  - Only network errors and 408, 429 and 5xx responses are retried, up to `INGEST_MAX_RETRY_ATTEMPTS` (5),
    with backoff, jitter and `Retry-After`.
  - Retries keep the same event IDs.
- **Lost responses:** when a response is lost after the server commits, the retry's `duplicate` counts as
  success.
- **Secrets:** the token never appears in errors or logs.

### 08. Sample-commerce simulator

Areas: `apps/sample-commerce`.

- `make simulate` sends checkouts (`order.created`, `payment.captured`, `order.completed`) through a local
  proxy that drops responses after forwarding.
- Every event is stored exactly once, despite the retries.

### 09. Kafka and the outbox relay

Areas: Compose `events` profile, `make events-up` and `make events-down`, `services/ingestion-gateway`
(`cmd/relay`).

- **Topics:** they are created by a rerunnable step. Automatic creation is off, and the controller port
  is not published.
- **Relay crash:** killing the relay between publishing and deleting gives a repeat on the stream and
  nothing lost.
- **Kafka outage:** with Kafka stopped for longer than five poll cycles, ingestion succeeds and the
  backlog gauge rises. After Kafka returns, the backlog drains with nothing parked.
- **Poison row:** one unpublishable row among other tenants' rows is parked, and the rest are published.
- **Message contents:** messages contain no `data`.
- **Leadership:** only one relay is active at a time.
- **Where tests run:** Kafka tests run locally with `make test-events`. The relay's database queries are
  also tested in CI.

### 10. Event worker

Areas: `services/event-worker`, `services/internal/platform`.

Three pull requests: the Go code that the worker shares with the gateway and relay (10a), the worker (10b), and replay
(10c).

- **Repeats:** duplicates and redeliveries leave correlation summaries unchanged. Killing the worker
  between its commit and the offset commit changes nothing twice.
- **Forged messages:** an unknown record, another tenant's record, and a message that disagrees with the
  stored event each go to the dead-letter topic.
- **Offsets:** offsets are committed synchronously after each message.
- **Crash loops:** a message that crashes the worker on every start, placed after several good messages,
  is the one dead-lettered after the attempt limit.
- **Database errors:** transient ones do not count as attempts; others do.
- **Dead letters:** they carry reason headers and no `data`.
- **Replay:** it takes an explicit range and commits nothing. Replaying a range twice changes nothing the
  second time.
- **Metrics:** the lag metrics are recorded and read in tests.

### 11. Console: agent credentials and event explorer

Pages: agent credentials (11a); event list, event detail and correlation timeline (11b).

- **Tokens:** a new token is shown once, then removed from memory. Revoking asks for confirmation.
- **Escaping:** `data`, `source` and `dataschema` are rendered as escaped text. A test with a script
  payload and a `javascript:` URI proves it.
- **States and keyboard:** loading, empty, error and permission-denied states exist. Every action works
  by keyboard.
- **Caching:** cache keys contain the organization ID.
- **Response size:** the console's proxy refuses API responses over 1 MiB. One accepted event can reach about
  1.2 MB, because PostgreSQL writes `1e20` as 21 digits, and a page of 100 large events about 1.6 MB. Raise the
  limit, or read smaller pages, and test it with the largest event.

### 12. End-to-end journey, seed data and documentation

- **Browser test:**
  1. Create a credential in the console.
  2. Run the simulator with lost responses.
  3. Check the explorer shows each event once and each timeline in order.
- **Refusals:** an outsider gets 404, a viewer is refused, and a revoked credential gets 401.
- **Clean clone:** the documented commands start everything, including the `events` profile.
- **Docs:** README, runbook, threat model, roadmap, OpenAPI and the ingestion schemas match the result.

## Test coverage

| Concern | Unit | Integration (CI) | Local only | Browser |
|---|---|---|---|---|
| Envelope validation and JSON rules | 02, 05 | 05 | – | – |
| Credentials and permissions | 03 | 03, 05, 06 | – | 12 |
| Limits | 05 | 05 | – | – |
| Tenant isolation, including workers | – | 04, 05, 06, 10 | 10 | 12 |
| Duplicates, retries and races | 07 | 03, 05, 10 | 08, 09 | 12 |
| Stream delivery, parking and dead letters | 10 | 09, 10 (database side) | 09, 10 | – |
| Secret redaction and script injection | 05, 07 | 03, 05 | – | 11, 12 |

## Configuration changes

Added by the task that first needs them, with placeholders in `.env.example`:

| Setting | Task |
|---|---|
| `AGENT_CREDENTIAL_TTL_DAYS` (90) | 03 |
| `INGEST_DB_PASSWORD`, `RELAY_DB_PASSWORD`, `WORKER_DB_PASSWORD`; `INGEST_DATABASE_URL`, `RELAY_DATABASE_URL`, `WORKER_DATABASE_URL` | 04 |
| `INGEST_HOST` (127.0.0.1), `INGEST_PORT` (8090) and `INGEST_DB_POOL_MAX` (10) | 05 |
| `INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE` (600), `INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE` (60), `INGEST_BYTES_PER_MINUTE` (16 MiB), `TENANT_INGEST_BYTES_PER_MINUTE` (32 MiB), `INGEST_GLOBAL_BYTES_PER_MINUTE` (64 MiB), `INGEST_MAX_CONCURRENT_REQUESTS` (64) | 05 |
| These start being read: `INGEST_MAX_EVENT_BYTES`, `INGEST_MAX_BATCH_EVENTS`, `INGEST_MAX_BATCH_BYTES`, `INGEST_REQUEST_TIMEOUT_MS`, `INGEST_ALLOWED_CLOCK_SKEW_SECONDS`, `INGEST_RATE_LIMIT_PER_MINUTE`, and `TENANT_INGEST_RATE_PER_MINUTE`, whose default becomes 1,800 | 05 |
| `INGEST_MAX_RETRY_ATTEMPTS` starts being read by the SDK | 07 |
| `SAMPLE_COMMERCE_INGEST_URL`, `SAMPLE_COMMERCE_AGENT_TOKEN` | 08 |
| The existing `KAFKA_*` settings start being read. `RELAY_BATCH_SIZE` (100), `RELAY_POLL_INTERVAL_MS` (200), `RELAY_PRODUCE_TIMEOUT_MS` (5000), `RELAY_MAX_ATTEMPTS` (5) | 09 |
| `KAFKA_CONSUMER_GROUP` becomes `continuityos-correlation-projector`; `WORKER_MAX_ATTEMPTS` (5) | 10 |

`INGEST_DEDUP_RETENTION_HOURS` stays unread: duplicates are detected for as long as events are stored
([ADR-0006](../adr/0006-event-envelope.md#5-identity-duplicates-and-conflicts)).

## Rollback

Milestone 2 adds tables, roles and services, and changes no existing data. Until it ships, revert the
pull request and run each migration's `down`.

Deleting the Kafka volume loses no events, because PostgreSQL holds them all. Dead letters and their
reasons are lost with it.

## Decisions made at the gate

Made while planning, on 2026-12-21:

- **Envelope:** both `data` and `payload` are accepted. Only `data` is stored and emitted. An event with
  both is rejected.
- **`sequence`:** integers are accepted and stored as zero-padded strings.
- **Gateway:** written in Go, as [ADR-0001](../adr/0001-monorepo-and-language-boundaries.md) says. Go is
  installed with Homebrew before task 05, after asking.
- **Stream:** Milestone 2 includes the stream, the relay and a first consumer.
- **Broker:** Apache Kafka, not Redpanda. Redpanda's license forbids use outside one's own organization,
  it reports usage by default, and its repository was archived on 2026-11-12.
- **Viewers:** they do not get `events:read`.
- **Defaults:** credentials last 90 days. Rate limits count events and bytes. The gateway listens on
  127.0.0.1:8090.
- **CI:** `project-checks` may grow to under 60 s once Go is added. Kafka tests stay local.

## Unresolved decisions

None.
