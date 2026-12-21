# ADR-0007: Ingestion architecture and delivery guarantees

- Status: Accepted
- Date: 2026-12-21
- Decision owners: Repository owner
- Related issue/PR: Milestone 2, [task 01](../planning/milestone-2-event-ingestion.md)

## Context

Milestone 2 must accept events durably, make each one count once despite retries, and put them on a
stream for the Milestone 3 evaluator. Section 10.3 of the specification requires a documented durability
boundary and forbids an unsafe write to two stores. Section 10.4 asks for the guarantee at each boundary.
[ADR-0001](0001-monorepo-and-language-boundaries.md) assigns ingestion and event processing to Go.

The repository owner decided on 2026-12-21:

- the ingestion gateway is written in Go;
- Milestone 2 includes the stream, a relay that publishes to it, and a first consumer;
- the broker is Apache Kafka, not Redpanda.

The following were tested on 2026-12-21.

**PostgreSQL 18.7**, with forced row-level security and non-owner roles:

| Scenario | Result |
|---|---|
| Insert an event with no tenant context | Refused by row-level security |
| Insert the same identity twice with `ON CONFLICT DO NOTHING` | Second insert does nothing; the stored hash can be read to tell a duplicate from a conflict |
| Two concurrent inserts of the same identity | The second waits for the first to commit, then does nothing. One row |
| Ingest role updates or deletes an event | Permission denied |
| Relay role, no tenant context, with its own policy | Reads every tenant's queue rows and events; cannot change events or add queue rows |
| Relay claims rows with `FOR UPDATE SKIP LOCKED`, holding only `SELECT` and `DELETE` | **Permission denied.** Row locks need `UPDATE` on at least one column. Granting `UPDATE` on one counter column alone works, and changing `tenant_id` stays denied |
| Consumer records the same message twice | Second insert does nothing |
| Consumer, tenant 1 context, record ID from tenant 2 | Refused by the composite foreign key. Foreign-key checks are not hidden by row-level security |
| Consumer claims tenant 2 while its context is tenant 1 | Refused by row-level security |

**Brokers.** Each ran as one node, and 50,000 records of 1 KiB were produced with `acks=all` and
idempotence on, then consumed. These figures compare footprints on one laptop; they are not benchmarks.

| Broker | Memory after the run | Findings |
|---|---|---|
| Redpanda v26.3.2, `--mode dev-container --smp 1` | 538 MiB | Usage reporting is on by default (`enable_metrics_reporter=true`). The license forbids making the software available outside one's own organization. The GitHub repository was archived on 2026-11-12 |
| `apache/kafka:4.4.0`, KRaft, 256 MB heap | 368 MiB | Apache 2.0. The image's defaults allow automatic topic creation and use a 1 GB heap. Setting `KAFKA_AUTO_CREATE_TOPICS_ENABLE=false` worked: producing to a missing topic created nothing |
| `apache/kafka-native:4.4.0` | 217 MiB | Same behaviour, but the project calls the image experimental and for development only. It has no command-line tools |

The Kafka image uses none of its defaults once any `KAFKA_` variable is set, so every required setting
must be given.

## Decision drivers

- An acknowledged event is never lost.
- Retries and redeliveries change nothing a second time.
- Ingestion keeps working when the stream is down.
- One bad event or message cannot stop processing for other tenants.
- Each process can reach only the data it needs.
- Free, open-source and local, with modest memory.

## Considered options

### Durability boundary

- **PostgreSQL commit, then an outbox relay to the stream (chosen).** Deduplication is a unique
  constraint, the console reads what was acknowledged, and the stream can be rebuilt from the database.
- **Broker acknowledgement first, consumer writes to PostgreSQL.** Faster to acknowledge, but
  deduplication moves to every consumer, and an acknowledged event is invisible until a consumer runs.
- **Write to both in the request.** Rejected by the specification: the two can disagree after a crash.

### Outbox

- **Separate queue table of record IDs (chosen).** Stored events never change, so the ingest role has no
  update permission at all. Queue churn stays in one small table.
- **`published_at` column on the events table.** No second table, but every event is updated once, and
  the events table needs an update grant.

### Broker

- **Apache Kafka, official JVM image (chosen).** Apache 2.0, no usage reporting found, maintained by the
  Kafka project, and includes the tools to create topics.
- **Redpanda.** The specification's choice, but the license, default usage reporting and archived
  repository above.
- **Kafka native image.** Least memory, but experimental and without tools.
- **No broker; consumers poll PostgreSQL.** Fewest parts, but the specification and Milestone 3 rely on
  consumer groups, partitions and replay.

### Stream message

- **A pointer: the event's attributes without `data` (chosen).** The relay never needs to read event
  bodies, and no tenant's application data sits on a broker without authentication. Consumers read the
  body from PostgreSQL under the tenant's context.
- **The full event.** Consumers save a read, but every tenant's data would pass through the one
  cross-tenant process and sit on the broker, including in dead letters. Milestone 3 may revisit this in
  its own ADR, together with Kafka authentication.

## Decision

### 1. Components

```mermaid
flowchart LR
  P[Producer + SDK] -- agent token --> G[ingestion-gateway<br/>Go 127.0.0.1:8090]
  G -- continuityos_ingest<br/>one transaction --> DB[(PostgreSQL<br/>event_inbox + event_outbox)]
  R[relay<br/>Go, one active] -- continuityos_relay<br/>attributes only --> DB
  R -- acks=all, idempotent --> K[Kafka<br/>continuity.events.v1]
  K --> W[event-worker<br/>Go]
  W -- continuityos_worker<br/>tenant per message --> DB
  W -- permanent failures --> D[Kafka<br/>continuity.events.dlq.v1]
  A[control-api] -- continuityos_app<br/>events read only; credentials --> DB
```

| Component | Location | Owns | If it fails |
|---|---|---|---|
| Ingestion gateway | `services/ingestion-gateway`, `cmd/gateway` | Accepting events, `event_inbox`, `event_outbox` inserts | Producers retry; nothing is acknowledged |
| Relay | `services/ingestion-gateway`, `cmd/relay` | Publishing the outbox | The outbox grows; ingestion continues |
| Event worker | `services/event-worker` | `processed_events`, `correlation_summaries`, `consumer_attempts` | Correlation summaries fall behind; events are still visible |
| Kafka | Compose `events` profile | The stream and dead letters | Relay and worker wait; ingestion continues |
| Control API | `services/control-api` | Reading events and summaries; credential management | Console pages fail |

- **Shared code:** the Go modules share a `go.work` at the repository root. They share schemas and
  fixtures with TypeScript, never internal types.
- **Migrations:** every table's migrations stay in the control API's single migration sequence. One
  schema has one migration history and one migration role.
- **Development:** the Go services run on the host, like the control API. Compose runs Kafka and its
  topic-creation step, started and stopped by their own Makefile targets.
- **Health:**
  - The gateway serves `/health/live` and `/health/ready` on its own address.
  - The relay and worker have no network listener.
- **Metrics:** all three are instrumented with OpenTelemetry and export nothing by default, as the control
  API is ([ADR-0003](0003-control-api-technology-stack.md)). Tests read metrics through in-memory readers.

### 2. Delivery guarantees

| Boundary | Guarantee |
|---|---|
| Producer → gateway | At-least-once. The SDK retries with the same event IDs, and deduplication makes the effect happen once |
| Gateway → PostgreSQL | An event is acknowledged only after its transaction commits. Valid events in a request commit together |
| PostgreSQL → Kafka | At-least-once. A queue row is deleted only after Kafka confirms the record, so a crash in between publishes it again |
| Kafka → worker | At-least-once. The offset is committed after the worker's transaction, and `processed_events` drops repeats |
| Worker → evaluator, incidents | Milestone 3 |

Nothing is exactly-once end to end. Each effect is made idempotent instead.

### 3. Request handling

The cheapest checks run first, and nothing reaches PostgreSQL before the token's format is checked:

1. **Address limits:** apply the per-address limit, keyed by the socket address. `X-Forwarded-For` is
   ignored.
2. **HTTP limits:**
   - header size and read timeouts;
   - the cap on concurrent requests;
   - the content-type and content-encoding checks;
   - the declared `Content-Length`, which must be present and at most 1 MiB.

   The body is not read yet.
3. **Token format:** check the format, then the per-address limit on failed authentication. Tokens that
   matched an active credential in the last minute skip that limit, so one misconfigured producer cannot
   lock out others at the same address. They still go through both credential reads.
4. **Credential:** find it by hash without a lock
   ([ADR-0008, section 2](0008-agent-credentials-and-ingestion-security.md#2-authenticating-a-request)).
5. **Credential limits:** apply the per-credential, per-organization and gateway-wide limits, keyed only by
   verified IDs ([ADR-0008, section 3](0008-agent-credentials-and-ingestion-security.md#3-limits)). Then
   read the body, through a reader capped at the declared length.
6. **Validation:** validate every event ([ADR-0006](0006-event-envelope.md)). This is CPU only, and no
   transaction is open.
7. **Write transaction:**
   - lock the credential and read it again;
   - set the tenant and check its scope;
   - insert valid events with `ON CONFLICT DO NOTHING`;
   - read the stored hash for any that conflicted;
   - insert queue rows for new events;
   - commit.
8. **Response:** respond with each event's status.

| Status | Code | When |
|---|---|---|
| 200 | – | The request was processed; each item has its own status |
| 400 | `INVALID_REQUEST` | Not JSON, not UTF-8, wrong shape, or more than 100 events |
| 401 | `UNAUTHENTICATED` | Missing, malformed, unknown, expired or revoked credential, or a user token |
| 403 | `SCOPE_INACTIVE` | The credential's project, system or environment is not active |
| 411 | `LENGTH_REQUIRED` | No `Content-Length` |
| 413 | `PAYLOAD_TOO_LARGE` | Body larger than 1 MiB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Not `application/json`, or a content encoding other than `identity` |
| 429 | `RATE_LIMITED` | With `Retry-After` |
| 503 | `UNAVAILABLE` | Database unreachable, too many concurrent requests, or the request timed out. Nothing was accepted; retry |

- **Timeouts:** the request is bounded by `INGEST_REQUEST_TIMEOUT_MS` (5000), and its transaction by
  statement, lock and idle-transaction timeouts.
- **Request IDs:** a client's `X-Request-ID` is kept only if it is a UUID, as in the control API.

### 4. Tables

| Table | Holds | Changes |
|---|---|---|
| `event_inbox` | One row per accepted event. Typed columns: scope, service, the accepting credential, identity, type, event time, receipt time, skew flag, correlation, causation, trace ID, sequence and content hash. The envelope and `data` as `jsonb` | Insert only |
| `event_outbox` | Queue of record IDs not yet published, with `publish_attempts` and `parked_at` | Inserted with the event; deleted after publishing |
| `processed_events` | (`consumer`, `tenant`, `record`) for each message a consumer has handled | Insert only |
| `correlation_summaries` | Per tenant, environment and correlation ID: first and last event time, event count, latest type | Upserted by the worker |
| `consumer_attempts` | Per consumer group, topic, partition and offset: how often processing started there after a restart or reassignment. No tenant data | Upserted by the worker |

- **Indexes:** they follow specification section 12.3, plus the unique identity of
  [ADR-0006](0006-event-envelope.md#5-identity-duplicates-and-conflicts).
- **Foreign keys:** `event_inbox` references `environments`, `agent_credentials` and, when a service is
  set, `service_environments` through composite keys that include `tenant_id`. The database, not only the
  gateway, guarantees an event's service belongs to its environment.
- **Row-level security:** every tenant table has it forced. `consumer_attempts` holds no tenant data. It
  has forced row-level security with a policy for the worker role only, and the catalog test lists it
  among the tables without a tenant.
- **Credential index:** (`tenant_id`, `credential_id`, `received_at`) lists what one credential sent.
- No partitioning until measurements justify it.

### 5. Relay

- **Leadership:** one relay is active at a time, holding the PostgreSQL advisory lock (1, 0). A second
  instance waits as a standby. Every advisory lock in ContinuityOS uses the two-integer form, and the
  first integer is its class ([ADR-0008, section 2](0008-agent-credentials-and-ingestion-security.md#2-authenticating-a-request)).
- **Claiming:** it claims up to `RELAY_BATCH_SIZE` (100) unparked queue rows, ordered by
  `publish_attempts` then ID, with `FOR UPDATE SKIP LOCKED`.
- **Publishing:** it sends a claim's rows together and waits once, for at most
  `RELAY_PRODUCE_TIMEOUT_MS` (5000). Rows Kafka confirms are deleted in the claim's transaction.
- **Counting failures:**
  - A row that fails for a reason of its own, such as its size or an unreadable value, has
    `publish_attempts` incremented.
  - Broker and network errors increment nothing. The relay backs off as a whole, so an outage never
    parks rows.
- **Parking:** a row that reaches `RELAY_MAX_ATTEMPTS` (5) is parked (`parked_at` set) and skipped from then
  on. One unpublishable row cannot block the queue for other tenants. A gauge shows parked rows, and the
  runbook shows how to unpark them.
- **Timeouts:** the relay role's `transaction_timeout` (15 s) is longer than the produce wait. A claim is
  never held longer than that, even if Kafka hangs. `RELAY_POLL_INTERVAL_MS` (200) sets how often it looks
  for work.
- **Message key:** `tenant_id:correlation_id`, so one business transaction stays on one partition.
  Consumers take the tenant from the value, never from the key.
- **Message value:** a CloudEvent without `data`.
  - It holds `specversion`, `id`, `source`, `type`, `time`, `correlationid`, `causationid`,
    `traceparent`, the scope attributes, `serviceid`, `cosrecordid` and `cosreceivedtime`.
  - `time` is the stored UTC value, not the producer's text.
  - The relay can read only these typed columns, never the body or the stored envelope.
- **Ordering:** a partition holds events in roughly the order they were committed. That is not the order
  producers sent them. Concurrent requests can commit out of ID order, producers retry, and failed rows
  are retried later. Consumers must order by event time and tolerate late arrivals, which Milestone 3
  defines.
- **Backlog:** the relay exposes the queue's size, the age of its oldest row and the parked count.
  Ingestion does not slow down when the backlog grows in Milestone 2; the byte limits in ADR-0008 bound
  how fast it grows.

### 6. Topics

| Topic | Partitions | Retention |
|---|---|---|
| `continuity.events.v1` | 3 | 7 days and a size limit |
| `continuity.events.dlq.v1` | 1 | 7 days and a size limit |

Automatic topic creation is off. A one-shot Compose service creates the topics and is safe to rerun.

### 7. Worker

- **Consumer group:** `continuityos-correlation-projector`. Each future function, such as the evaluator,
  gets its own group (specification section 18.2).
- **For each message:**
  1. Parse the value.
  2. In one transaction:
     - set the tenant from the value;
     - read the stored event by (`tenant`, `record`) and compare it with the message's attributes;
     - insert into `processed_events`;
     - if the message is new, update `correlation_summaries` from the **stored** event.
  3. Commit, then commit the Kafka offset.
- **Projection:** the summary uses minimum, maximum and count. Ties in time are broken by record ID, so
  any delivery order gives the same result, and duplicates are already filtered out.
- **Failures:**

  | Kind | What happens |
  |---|---|
  | **Permanent** | Sent to the dead-letter topic at once: an unparseable value, a record that does not exist for that tenant, a message that disagrees with the stored event, or a row-level security refusal |
  | **Transient** | Retried with backoff without moving the offset: lost connections and PostgreSQL error classes `08`, `53` and `57P01`–`57P03` |
  | **Anything else** | Counts as an attempt. After `WORKER_MAX_ATTEMPTS` (5) it goes to the dead-letter topic. A panic is recovered and counted |

- **Offsets:** automatic offset commits are off. The worker commits each message's offset synchronously
  after its transaction, so the committed offset is always the next message to process.
- **Crash loops:**
  - When the worker is assigned a partition, and once PostgreSQL is reachable, it increments the count for
    that partition's committed offset in `consumer_attempts` before processing.
  - The count resets when that offset is committed, or when the message ends in a transient error.
  - A message that crashes the whole process `WORKER_MAX_ATTEMPTS` times in a row is dead-lettered.
  - Ordinary rebalances seldom reach that count, because the message usually completes in between.
- **Dead letters:** each keeps the original key and value, which hold no `data`. Headers carry the reason
  code, a sanitized message, the source topic, partition and offset, the attempt count, the time and the
  consumer group.
- **Replay:** a worker subcommand (`make dlq-replay`) copies dead letters back to the main topic.
  - The operator gives an explicit range of offsets or times, and optionally a reason. Nothing is
    committed, so no dead letter becomes unreachable, and a dry run changes nothing.
  - It logs the range, offsets, reason codes and record IDs only.
  - Messages that fail again become new dead letters after the range, so replaying a range never grows it.
  - Replay is safe to repeat because the worker ignores repeats.
- **Metrics:** `continuity_event_processing_lag_seconds` (processing time minus receipt time),
  consumer-group lag, and `continuity_dead_letter_events`.

### 8. Libraries

Each library is pinned only after it has been released for at least a week. Its license must be
open-source, which is checked when it is added.

| Need | Choice |
|---|---|
| HTTP, logging, hashing | Go standard library (`net/http`, `log/slog`, `crypto/sha256`) |
| PostgreSQL | `pgx` v5 |
| Kafka | `franz-go`: pure Go, with an idempotent producer and consumer groups |
| Telemetry | OpenTelemetry Go |
| JSON | A strict tokenizer over raw bytes. It uses `encoding/json/v2` (`jsontext`) if the pinned Go release ships it without an experiment flag, otherwise our own. Either is held to ADR-0006 by the shared fixtures and a differential fuzz test |

Choosing a different library for any row needs a new ADR.

### 9. Kafka in development

- Compose `events` profile with `apache/kafka:4.4.0` as one KRaft node.
- 256 MB heap and a 768 MB memory limit.
- Only the client port, 9092, is published, on loopback. The controller port is never published.
- `make events-up` and `make events-down` start and stop the profile and keep its volume.
- The core profile is unchanged, so Milestone 1 work does not need Kafka.

### 10. Tests

- Go unit tests and PostgreSQL integration tests run in CI, in the existing `project-checks` job.
- Tests that need Kafka run locally with `make test-events`, as browser tests do.
- With Go, the job is expected to grow from about 40 s to under 60 s, which is one billed minute.

## Consequences

### Positive

- An acknowledged event is in PostgreSQL and visible in the explorer at once.
- Kafka or the worker can be down without losing events or stopping ingestion.
- Every boundary's guarantee is stated and tested.
- No poison event or message can stop processing for other tenants.

### Negative / trade-offs

- **More to run:** three Go processes and a broker, instead of one API.
- **Freshness:** correlation summaries are eventually consistent.
- **Extra read:** the worker reads every event back from PostgreSQL.
- **Disk:** stored events grow by up to the gateway-wide byte limit, whether or not Kafka is up. That is
  64 MiB a minute, or about 3.75 GiB an hour, and nothing deletes them yet. This is accepted for local
  development only: a retention job and a free-space guard are needed before any shared deployment. The
  outbox itself holds only record IDs.
- **No retention:** events and processed-message records are not deleted until a retention job exists.
- **Throughput:** one relay instance limits publishing throughput. Measuring that belongs to Milestone 8.

### Security and privacy

- **Relay:** it is the only process that reads every tenant's rows without a tenant context, and it
  reads attributes, never event bodies. Its exception is narrow and tested
  ([ADR-0008, section 5](0008-agent-credentials-and-ingestion-security.md#5-database-roles)).
- **Worker:** it chooses a tenant from each message, but row-level security, the composite foreign key
  and its read of the stored event mean a forged or altered message cannot change what it records.
- **Broker:** it has no authentication locally. Any local process could read pointers, or move or delete
  consumer offsets, which would quietly skip summaries. A shared environment would need TLS,
  authentication and ACLs on Kafka. Nothing detects moved offsets yet; a per-tenant reconciliation gauge
  is a follow-up.
- **Dead letters:** they never contain `data`.

### Data and compatibility

- The topic name carries its version. A breaking message change needs `continuity.events.v2` and a
  period when both are published.
- `KAFKA_CONSUMER_GROUP` changes from `continuityos-event-evaluator` to
  `continuityos-correlation-projector`.
- This is a difference from specification section 7: Apache Kafka replaces Redpanda. Code uses only the
  Kafka protocol, so changing the broker again needs no code change.

### Operations and recovery

- **Lost Kafka volume:** no event is lost. Rows still in the outbox are published again. Events already
  published can be queued again by a documented statement. It runs as the migration role once per tenant,
  setting `app.tenant_id` as [ADR-0004](0004-tenant-isolation-and-api-routing.md#1-database-roles)
  requires. Dead letters and their reasons live only in Kafka and are lost with it.
- **Runbook entries:** Kafka down, outbox backlog, parked rows, dead letters, replay.

### Cost

Free and local. About 400 MB more memory while the `events` profile runs.

## Validation plan

- **Concurrency:** parallel requests with one event identity create one row.
- **Crashes:**
  - Killing the relay between publishing and deleting gives a repeat on the stream and nothing lost.
  - Killing the worker between its commit and the offset commit changes no summary twice.
- **Outages:**
  - With Kafka stopped for longer than five poll cycles, ingestion succeeds and the backlog gauge rises.
  - After Kafka restarts, the backlog drains with nothing parked.
- **Poison inputs:**
  - One unpublishable row among other tenants' rows is parked, and the rest are published.
  - A message that crashes the worker on every start, placed after several good messages, is the one
    dead-lettered after the attempt limit.
- **Forged messages:** an unknown record, another tenant's record, and a message that disagrees with the
  stored event each go to the dead-letter topic.
- **Replay:** replaying the same range twice changes no summary the second time, and dead letters that
  fail again land after the range.
- **Revisit** if one relay cannot keep up, if the outbox needs backpressure, or if consumers need event
  bodies on the stream.
