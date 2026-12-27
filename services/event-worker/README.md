# event-worker

A Go program that reads the event stream and keeps one summary of each correlation: its first and last event time, its
number of events and its latest type. `GET /organizations/{org}/correlations` returns the summaries
([ADR-0007, section 7](../../docs/adr/0007-ingestion-architecture-and-delivery.md#7-worker)).

_Status: Milestone 2, task 10. Milestone 3 adds the contract evaluation engine (task 05, below); the evaluator program
that runs it arrives in task 06b._

## Running it

```sh
make events-up   # Kafka and its topics
make migrate     # the worker needs migration 0007
make worker      # builds bin/worker; make relay fills the stream
```

`make worker` passes only the settings listed in [`internal/config/settings.json`](internal/config/settings.json) from
`.env`. The worker has no network listener.

| Setting | Default | Meaning |
|---|---|---|
| `WORKER_MAX_ATTEMPTS` | 5 | Failures, or crashes in a row, after which a message is dead-lettered |
| `KAFKA_CONSUMER_GROUP` | `continuityos-correlation-projector` | The group whose offsets it moves |
| `KAFKA_TOPIC_EVENTS`, `KAFKA_TOPIC_DEAD_LETTER` | `continuity.events.v1`, `continuity.events.dlq.v1` | They must differ |

An older `.env` has `KAFKA_CONSUMER_GROUP=continuityos-event-evaluator`, which `make setup` keeps. The worker refuses it,
because that group belongs to Milestone 3's evaluator, and says what to change.

## What happens to a message

1. The worker parses the value. The tenant comes from the value, never from the key.
2. In one transaction it:
   - sets the tenant, so that row-level security hides every other organization;
   - reads the stored event and compares every attribute of the message with it;
   - inserts the event into `processed_events`;
   - if it was not there yet, adds the **stored** event to `correlation_summaries`.
3. It commits the transaction, and then the message's offset. It waits for Kafka to confirm the offset before the next
   message.

- **At least once:** a crash between the two commits repeats the message, and `processed_events` drops the repeat. It
  records the consumer as `correlation-projector`, not as the consumer group. A worker that joins another group reads
  the stream again and counts nothing twice.
- **Any order:** the summary holds a minimum, a maximum and a count. Of two events at the same time, the one with the
  higher record ID is the latest.
- **Several workers** can run. Kafka shares the three partitions between them.

## Failures

| Kind | Examples | What happens |
|---|---|---|
| Permanent | See the first four reason codes below | Dead-lettered at once |
| Transient | A lost connection; SQLSTATE classes `08` and `53`, and `57P01` to `57P03` | Tried again after 0.5 seconds, then less often, up to every 10 seconds. It never counts, and the offset stays |
| Anything else | Another database error, a panic | Tried `WORKER_MAX_ATTEMPTS` times, then dead-lettered |
| The worker dies | A crash that cannot be recovered | Counted at the next start, as below |

**Crash loops.** A process that dies cannot say which message killed it. So at the first message of each partition it is
assigned, before processing it, the worker adds one to a count in `consumer_attempts`. That offset is the group's
committed offset or, if there is none, the first that Kafka still has. The count returns to zero in the transaction that
handles the message, and after a transient error.
A message is dead-lettered at the first start after `WORKER_MAX_ATTEMPTS` counted ones. The crash that happened while
the worker was still working through earlier messages is not counted, so those messages are never blamed, and the bad
one can get one attempt more.

**Kafka is unavailable, or the group has given the partitions away.** The worker leaves the stream and joins again,
which starts at the committed offsets.

**One worker is stuck and another joins or leaves.** Kafka waits up to 20 seconds for the stuck one, and then goes on
without it. Meanwhile the others can handle one more message each, whose offset waits with them.

**A batch that expands too much.** The topic limits a batch only as it is compressed. One that expands to more than
4 MiB is not read. It becomes one dead letter without a key or value, and the offset moves past the whole batch. The
relay never writes such a batch.

**Missing grants.** PostgreSQL reports a missing privilege and a refusal by row-level security with the same code,
42501. The worker checks its grants when it connects, and again when it gets that code. A missing grant stops the
worker. Otherwise a setup mistake would send every message to the dead-letter topic.

## Dead letters

A dead letter keeps the original key and value, which hold no `data`. Its headers say why:

| Header | Content |
|---|---|
| `dlq-reason` | A reason code from the table below |
| `dlq-message` | An explanation. It never quotes the message or a database error's text |
| `dlq-source-topic`, `dlq-source-partition`, `dlq-source-offset` | Where the original is |
| `dlq-attempts` | How often it was tried |
| `dlq-time` | When it was given up, in UTC |
| `dlq-consumer-group` | The group that gave it up |
| `dlq-omitted-bytes` | Only if the key and value were left out, because Kafka refused the dead letter with them for its size |

| Reason | Meaning |
|---|---|
| `INVALID_MESSAGE` | The value is not a message of the relay, or its batch expands too much to be read |
| `UNKNOWN_RECORD` | The organization has no such event: it does not exist, or it is another organization's |
| `EVENT_MISMATCH` | The message disagrees with the stored event. The explanation names the attributes |
| `TENANT_REFUSED` | Row-level security refused it |
| `PROCESSING_FAILED` | It kept failing for another reason |
| `CRASH_LOOP` | The worker kept crashing on it |

The offset moves only after Kafka has the dead letter. A crash in between can leave two copies.

## Replaying dead letters

`make dlq-replay` copies dead letters back to the event topic, once their cause is fixed:

```sh
make dlq-replay FROM=0 TO=9 DRY_RUN=1                 # what would be sent
make dlq-replay FROM=0 TO=9                           # offsets on the dead-letter topic, both included
make dlq-replay FROM=0 TO=9 REASON=PROCESSING_FAILED  # only this reason code
make dlq-replay SINCE=2026-12-23T09:00:00Z UNTIL=2026-12-23T10:00:00Z  # when Kafka stored them; UNTIL is excluded
```

- **An explicit range:** both ends must be given. The end is fixed before the first message is sent, so a message that
  fails again becomes a new dead letter after the range, and is not read in the same run.
- **Nothing is committed or deleted.** Every dead letter stays until Kafka's retention removes it. Replaying a range
  again is safe, because the worker ignores events that it has counted.
- **What is sent** is the original key and value, without the `dlq-` headers.
- **What is skipped,** with a line in the log: a dead letter without its content (`dlq-omitted-bytes`), one from
  another topic, one whose reason code the worker does not know, one that Kafka refuses for its size, and a batch
  that expands to more than 4 MiB, which the worker never writes.
- **If Kafka fails or you press Ctrl-C,** it stops and prints the command that goes on from there, with the same
  options.
- **No database:** it reads only the settings in
  [`replay-settings.json`](internal/config/replay-settings.json), and refuses to start with any database URL or other
  secret.

The log holds the range, offsets, reason codes and record IDs. Replaying a `CRASH_LOOP` before its cause is fixed
crashes the worker again, until the message is dead-lettered once more.

## Startup checks

The worker refuses to start, and names the reason, when:

- another program's secret is in its environment, or a setting is missing or invalid;
- `KAFKA_BROKERS` is not on this machine. Every later connection is checked too, because brokers tell clients which
  addresses to use;
- its session is not `continuityos_worker`, or `continuityos.role_problems()` finds anything;
- the role lacks a privilege that the worker's statements need.

## Metrics

They are exported nowhere yet ([ADR-0007, section 1](../../docs/adr/0007-ingestion-architecture-and-delivery.md#1-components)).

| Metric | Meaning |
|---|---|
| `continuity_event_processing_lag_seconds` | Histogram: from the gateway receiving an event to its summary. Repeats are not recorded |
| `continuity_consumer_group_lag_messages` | Messages after the committed offset, by `partition`, for the partitions this worker reads |
| `continuity_dead_letter_events` | Messages held on the dead-letter topic, by `stream` |

The last two are read from Kafka every 10 seconds, also while the worker is stuck on a message. They are absent while
Kafka does not answer.

The log names events by record ID, and messages by partition and offset. It never holds a producer's IDs or text.

## Shutting down

On `SIGINT` or `SIGTERM` the worker finishes the message in progress and commits its offset. Then it leaves the group, so
that another worker takes over at once. If Kafka does not answer, that takes a few seconds. After a crash, Kafka waits 10 seconds before it gives the partitions away.

## Evaluation engine

[`internal/engine`](internal/engine) decides contract outcomes
([ADR-0014](../../docs/adr/0014-contract-evaluation.md), sections 2 to 9). It has no database and no Kafka: given a
contract version, its events, any unresolved dead letters and the organization's watermark, it returns every instance
with its whole history of results.

- **Deterministic:** the history depends only on the events and their receipt times. The order in which events are
  given changes nothing, and neither does giving a stored event twice. A later watermark only adds results after those
  an earlier one gave; the one exception is `EVENT_DEAD_LETTERED`, which a replay resolves. The evaluator (task 06b)
  can therefore store results as they come and only ever append.
- **Evidence is fixed when a result is:** a `fail` seen before its cutoff lists the first window that the events
  received so far prove, and a `pass` its first end event received, so that later events cannot change a result
  already recorded.
- **Versions:** each event is judged by exactly one version. A key or correlation with an event in the previous
  version's horizon when a version took effect stays with the previous version until its drain ends, and passes to
  the new one after; otherwise it is the version's that was current when its first event arrived. Both versions
  ask the same question, with the previous version's horizon (`Period.PreviousHorizon`). The evaluator gives
  events from `Input.Lookback()` before the version took effect, which also lets an end event received just before
  a start count.
- **Bounded work:** a rule looks at the first 10,000 events of an `aggregate_count` key and the first 1,000 of a
  `temporal_sequence` key, in receipt order; a decision those beyond could change is `LIMIT_REACHED`. Each new event
  checks only the windows that contain it, and each event's key is read once per path, as a stream that skips the
  data around it.
- **Keys:** `KeyAt` encodes the value at a path with its type and exact value: `s:` and a string of 1 to 256
  characters, or `i:` and a signed 64-bit integer, so `7` and `"7"` differ and `7.0` is `7`. Number text is bounded
  before it is parsed. Anything else is missing. The evaluator hashes the encoding; it is never stored or shown.
- **Dead letters** count only in the version's environment, from its effective time to the cutoff. A key or start
  then gets `EVENT_DEAD_LETTERED`, which the real decision supersedes after the replay. A correlation waits instead
  (`HeldByDeadLetter`), because what it holds decides whether it has a result at all; the evaluator turns a long
  wait into `EVIDENCE_PENDING` (ADR-0014, section 8).
- **Contracts:** `DecodeContract` reads a version's normalized document and refuses unknown or misspelt members, values
  outside the schema's bounds and repeated rule IDs. Its test decodes every normalized form among the contract
  schema's shared fixtures.
- **Scenarios:** [`testdata/scenarios.json`](internal/engine/testdata/scenarios.json) holds event sequences and their
  expected results. Every scenario is also run in 30 shuffled orders, with repeats, and at every watermark between its
  receipts and cutoffs.

The engine keeps no state and does not hash keys, and the limit of 50,000 tracked items per version is the
evaluator's.

## Tests

| Command | Runs |
|---|---|
| `make go-check` (part of `make check`) | `gofmt`, `go vet`, unit tests with `-race` |
| `make test-integration` | Also the database tests, with the stream in memory, on a migrated database of their own |
| `make test-events` | Also the tests against the real Kafka: kills, crash loops, rebalances, outages and replay. Needs `make infra-up` and `make events-up`; CI does not run it |

The relay defines the message format separately, because the two programs can run different versions. Both are tested
against [`stream-messages.json`](../../packages/event-schema/fixtures/stream-messages.json).
