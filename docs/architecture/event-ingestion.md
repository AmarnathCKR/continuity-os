# Event ingestion architecture

**Partly built.** The ingestion gateway, its tables, agent credentials, the read API, the TypeScript SDK, the sample
shop, Kafka, the relay, the event worker and the replay of dead letters exist, and the console shows events and
correlations. This page describes the Milestone 2 design in
[ADR-0006](../adr/0006-event-envelope.md),
[ADR-0007](../adr/0007-ingestion-architecture-and-delivery.md) and
[ADR-0008](../adr/0008-agent-credentials-and-ingestion-security.md). The
[plan](../planning/milestone-2-event-ingestion.md) lists the tasks that build it.

```mermaid
flowchart LR
  S[Sample app + SDK] -- agent token --> G[Ingestion gateway<br/>Go 127.0.0.1:8090]
  G -- continuityos_ingest --> P[(PostgreSQL)]
  R[Relay<br/>Go] -- continuityos_relay<br/>attributes only --> P
  R -- events without data --> K[Kafka :9092<br/>continuity.events.v1]
  K --> W[Event worker<br/>Go]
  W -- continuityos_worker --> P
  W -. permanent failures .-> D[continuity.events.dlq.v1]
  D -. make dlq-replay .-> K
  B[Browser] --> C[Console :3000] --> A[Control API :8080]
  A -- continuityos_app --> P
```

## Accepting an event

```mermaid
sequenceDiagram
  participant SDK
  participant G as Gateway
  participant D as PostgreSQL
  SDK->>G: POST /ingest/v1/events, agent token, batch
  G->>G: Address limits, HTTP limits, token format
  G->>D: Find credential by token hash (no lock)
  Note over G,D: Unknown, expired or revoked: 401
  G->>G: Credential, organization and gateway limits; read the body
  G->>D: Read the credential's scope
  G->>G: Validate every event
  G->>D: BEGIN, shared advisory lock on the credential, read it again
  G->>D: Set tenant, check scope, insert new events and queue rows
  G->>D: Read stored hashes of identities that already existed
  G->>D: COMMIT
  G-->>SDK: 200 with accepted, duplicate or rejected for each event
  Note over SDK,G: A lost response is retried with the same IDs and returns duplicate
```

After the commit, the event is visible in the explorer. The relay publishes its attributes to Kafka. The
worker reads the stored event and adds it to its correlation summary. Both steps can repeat without
changing the result.

## Processing a message

```mermaid
sequenceDiagram
  participant K as Kafka
  participant W as Event worker
  participant D as PostgreSQL
  K->>W: Message: key, attributes, no data
  opt First message of a partition after a start or rebalance
    W->>D: Count this start at its offset
  end
  W->>D: BEGIN, set the tenant from the value
  W->>D: Read the stored event and compare it with the message
  W->>D: Insert into processed_events
  opt Not processed before
    W->>D: Update the correlation summary from the stored event
  end
  W->>D: COMMIT
  opt Unknown, altered or repeatedly failing: rolled back instead
    W->>K: Dead letter with reason headers, confirmed
  end
  W->>K: Commit the offset, confirmed
```

## Ownership

| Component | Owns | If it fails |
|---|---|---|
| Ingestion gateway | Accepting events, the event and queue inserts | Producers retry; nothing is acknowledged |
| Relay | Publishing queued events to Kafka, parking rows that keep failing | The queue grows; ingestion continues |
| Kafka | The event stream and dead letters | Relay and worker wait; ingestion continues |
| Event worker | Processed-message records, correlation summaries, attempt counts | Summaries fall behind; events stay visible |
| Control API | Agent credentials; reading events and summaries | Console pages fail; ingestion continues |

The Go programs share one library, [`services/internal/platform`](../../services/internal/platform/README.md): settings,
logging, the database role check and the loopback-only Kafka connection. They do not share message formats.

## Where to find each rule

| Topic | Location |
|---|---|
| Envelope attributes and JSON rules | [ADR-0006, sections 2 and 3](../adr/0006-event-envelope.md#2-attributes) |
| Duplicates and conflicts | [ADR-0006, section 5](../adr/0006-event-envelope.md#5-identity-duplicates-and-conflicts) |
| Rejection codes | [ADR-0006, section 7](../adr/0006-event-envelope.md#7-rejection-codes) |
| Guarantee at each boundary | [ADR-0007, section 2](../adr/0007-ingestion-architecture-and-delivery.md#2-delivery-guarantees) |
| Request order and status codes | [ADR-0007, section 3](../adr/0007-ingestion-architecture-and-delivery.md#3-request-handling) |
| Relay, ordering and topics | [ADR-0007, sections 5 and 6](../adr/0007-ingestion-architecture-and-delivery.md#5-relay) |
| Worker, dead letters and replay | [ADR-0007, section 7](../adr/0007-ingestion-architecture-and-delivery.md#7-worker) |
| Credentials and authentication | [ADR-0008, sections 1 and 2](../adr/0008-agent-credentials-and-ingestion-security.md#1-credentials) |
| Limits | [ADR-0008, section 3](../adr/0008-agent-credentials-and-ingestion-security.md#3-limits) |
| Permissions and routes | [ADR-0008, sections 4 and 6](../adr/0008-agent-credentials-and-ingestion-security.md#4-permissions) |
| Database roles and the relay exception | [ADR-0008, section 5](../adr/0008-agent-credentials-and-ingestion-security.md#5-database-roles) |

## Differences from the specification

`PROJECT_SPEC.md` is unchanged. Where they differ, the accepted ADRs take precedence over it.

| Spec section | Specification | Decision | Reason |
|---|---|---|---|
| 6.3, 7, 20.3 | Redpanda locally | Apache Kafka 4.4, one KRaft node | Redpanda's license forbids use outside one's own organization, it reports usage by default, and its repository is archived |
| 10.1, 10.2, 12.1 | Body in `payload`, also the column name | `data` stored and emitted; `payload` accepted as input | Valid CloudEvents, and producers following the specification still work |
| 10.2 | `payload` is schema-validated | Must be a JSON object; per-type schemas published, not enforced | Enforcing them is the rest of EVT-007 |
| 10.1 | Integer `sequence` | String; integers converted to 10-digit zero-padded strings | The CloudEvents `sequence` extension is a string that sorts as text |
| 10.2 | `time` in UTC | Any RFC 3339 offset, stored as UTC; more than 24 hours ahead is rejected | Producers need not convert; far-future events would distort every list |
| 10.2 | `tenantid`, `projectid`, `systemid`, `environmentid` required | Optional; taken from the credential and must match if present | Tenant identity comes from the principal, never from the request |
| 12.2 | Events unique by (`tenant_id`, `event_id`) | Unique by tenant, environment, service, `source` and `id` | CloudEvents identity is `source` plus `id`; one environment or service never suppresses another's events |
| 4.3 | Deduplicate by event ID and a configured idempotency key | Event identity only | The event ID is the idempotency key; a second key adds another way to disagree |
| 10.3 | Deduplication kept 72 hours | Kept as long as the event is stored, at least 7 days | The unique constraint is on stored events |
| 10.3 | An oversized event gets 413 | An oversized event is rejected alone with `EVENT_TOO_LARGE`; only an oversized body gets 413 | One event must not fail its batch |
| 10.3, 18.3 | Rate limit per agent credential, 600; per tenant, 600 | Events and bytes per credential and per organization, bytes for the whole gateway; organization default 1,800 | Batching and large events must not bypass limits, and one credential must not exhaust its organization |
| 12.1 | `event_inbox` with `status`; `event_outbox` for internal events | Insert-only `event_inbox`, `event_outbox` as a queue of record IDs, `processed_events`, `correlation_summaries`, `consumer_attempts` | Stored events never change, and consumers need deduplication and crash-loop protection |
| 10.4 | Stream carries events | Stream carries events without `data` | No application data on an unauthenticated broker or in the cross-tenant relay |
| 11.2 | `GET /events` | `/organizations/{org}/events`, `/events/{recordId}` and `/correlations` | The organization is in the path ([ADR-0004](../adr/0004-tenant-isolation-and-api-routing.md#7-routes)) |
| 11.3 | Response items have `eventId` and `status` | Also `index`, `recordId`, `code` and `path` | Events without a valid ID must still be identifiable |
| 19 | `KAFKA_CONSUMER_GROUP=continuityos-event-evaluator` | `continuityos-correlation-projector` | One group per function; the evaluator arrives in Milestone 3 |
| 4.1 | Viewers read dashboards and incidents | No `events:read` for viewers | Event data is application data |
| 6.3 | Gateway over HTTP or gRPC | HTTP only | gRPC is not needed yet |
| 20.3 | `events` profile holds the broker, gateway and worker | The profile holds Kafka; the Go services run on the host | Matches how the control API runs in development |
