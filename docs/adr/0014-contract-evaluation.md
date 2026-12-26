# ADR-0014: Contract evaluation

- Status: Accepted
- Date: 2026-12-26
- Decision owners: Repository owner
- Related issue/PR: Milestone 3, [task 01](../planning/milestone-3-contract-engine.md)
- Amends:
  - [ADR-0007](0007-ingestion-architecture-and-delivery.md), section 3: the gateway takes the receipt time
    from the database's clock, and its request timeout is at most 5 s;
  - [ADR-0007](0007-ingestion-architecture-and-delivery.md), section 7: the worker's consumer is shared, a
    message that runs out of time counts as an attempt, deadlocks are retried a bounded number of times, and
    each consumer may write only its own records;
  - [ADR-0008](0008-agent-credentials-and-ingestion-security.md), section 5: one more database role and one
    more cross-organization exception.

## Context

[ADR-0013](0013-contracts.md) defines contracts and their two rule types. This ADR decides how events are
checked against them and how each result is recorded (CON-004 to CON-006, and the time-window and
late-event parts of CON-007 and CON-008).

What already exists ([ADR-0007](0007-ingestion-architecture-and-delivery.md)):

- The gateway stores each event in `event_inbox` before it acknowledges it. Its receipt time is the start of
  the request, from the gateway host's clock; the database runs in Docker, whose clock can drift from it.
- The relay publishes each stored event to `continuity.events.v1`. Messages carry the tenant and record ID
  but no `data`. The key is `tenant:correlation`, so the events of one order can reach different partitions,
  and the relay can publish events out of their receipt order.
- The event worker commits each offset after its transaction, and dead-letters what it cannot process.
- The gateway sets `clock_skew` when an event's time and its receipt time differ by more than
  `INGEST_ALLOWED_CLOCK_SKEW_SECONDS` (300 by default). That covers a wrong clock and also an event delivered
  late.

Choices made at the gate on 2026-12-26:

- a step that never arrives is a `fail`, not `indeterminate`;
- the evaluator may read `data`, one organization at a time.

## Decision drivers

- **Deterministic:** results depend only on the events and their receipt times. A backlog, a restart, a
  dead letter or the order of processing can delay a result, but never change it.
- Every result names its rule and its evidence, and is never silently changed.
- One organization's contracts never see another's events, and one organization cannot stall the others.
- Values from event data are kept no longer than needed, and cannot be recovered from what is kept.

## Considered options

### Where the evaluator runs

- **A second program in `services/event-worker` (chosen).** It shares the worker's tested consumer, and
  event processing stays in Go ([ADR-0001](0001-monorepo-and-language-boundaries.md)).
- **Inside the event worker.** A slow contract would hold up correlation summaries, and one database role
  would need both sets of grants.
- **In the control API.** TypeScript would have to repeat the Kafka consumer.

### Knowing that every relevant event has been processed

- **A watermark per organization (chosen).** The evaluator advances, for each organization, the receipt time
  up to which every event has been processed or recorded as dead-lettered. It reads only receipt times and
  processing records, never event data, so one organization's backlog delays only its own decisions.
- **Search `event_inbox` at each deadline.** Reads every end event of a type in a window of up to 24 hours,
  with its `data`, for each deadline. One busy organization could load the shared database.
- **Track Kafka's end offsets for every partition.** It stalls every organization when one partition is
  slow, and a dead-lettered message still counts as consumed.

### Where deadlines are kept

- **A PostgreSQL table (chosen).** A restart loses none, and several evaluators share them with
  `FOR UPDATE SKIP LOCKED`.
- **In memory.** Lost at every restart and rebalance.

### Results that turn out wrong

- **Insert-only results, with a later one superseding (chosen).** History stays visible and auditable.
- **Update the result.** An incident (Milestone 4) could point at a result that later changes.
- **Never revisit.** A capture that arrives after `pass` would hide a duplicate payment.

## Decision

### 1. The evaluator

- **Program:** `cmd/evaluator` in `services/event-worker`, started with `make evaluator`.
- **Consumer group:** `EVALUATOR_CONSUMER_GROUP`, by default `continuityos-event-evaluator`. Each program
  refuses the other's group. Processing records use the constant consumer name `contract-evaluator`, so
  changing the group never counts an event twice.
- **Shared consumer:** offsets, failures, crash loops and dead letters work as in ADR-0007 section 7, with
  `EVALUATOR_MAX_ATTEMPTS` (5). Task 06a makes the role and consumer name parameters of the shared code.
- **Bounded work,** for both programs:
  - the evaluator's statements and lock waits time out before the message's own time limit;
  - a message that runs out of time counts as an attempt instead of looking like a database outage;
  - deadlocks and serialization failures (`40P01`, `40001`) are retried up to 3 times, then count as an
    attempt.

  So no message can block a partition: after 5 attempts it is dead-lettered.
- **Dead letters:** before the evaluator commits a dead letter's offset, it records the organization, record
  ID, type and receipt time in `evaluator_dead_letters`. If that fails, the offset is not committed. A
  replayed event that is processed resolves its row.
- **Error text:** database errors become fixed codes in logs and dead-letter headers. Their text, which can
  quote values, is never passed on.
- **For each message,** in one transaction:
  1. set the tenant from the message, read the stored event, and compare it with the message;
  2. insert into `processed_events`; if the row exists, stop;
  3. for each contract version and rule the event concerns, lock the rule's key row and record the event as
     evidence;
  4. record any result that section 8 allows to be recorded at once;
  5. commit, then commit the Kafka offset.

### 2. Producers and times

- **Trust:** a producer is trusted to report its own events. One that lies can always hide a violation by
  not sending the event. The design protects against honest faults: wrong clocks, retries, outages,
  backlogs and repeats.
- **Event time** (the producer's clock) decides whether events fall inside a window. Ties in time are broken
  by record ID.
- **Receipt time** decides cutoffs and whether an event is late. From this milestone on, the gateway reads it
  from the database's clock when it looks up the credential.
- **`clock_skew`** marks an event whose time cannot be trusted. It still counts towards a `fail`, but never
  makes a `pass`.
- A clock off by less than `INGEST_ALLOWED_CLOCK_SKEW_SECONDS` is not marked, so a rule can misjudge an event
  that close to the edge of its window. The runbook says so.

### 3. Which events a version sees

- An event concerns a contract version when its environment is the version's target environment and its
  type is listed in that version's `spec.eventSources`.
- **Effective time:** the publish transaction reads the database's clock and sets the version's effective
  time 10 s later, and it may last at most 5 s. Any event received at or after the effective time is
  therefore processed after the version is visible. The evaluator reads versions in each transaction.
- **Periods:** a version is **current** from its effective time until the next version's. It then **drains**
  for its longest `window` or `within`, plus its allowed lateness, plus the quiet period.
- **What each version owns:** a key, instance or correlation belongs to the version that was current when its
  first event was received. During its drain, a version keeps recording evidence for every key, so an end
  event processed before its start event is not lost; at decision time it judges only what it owns.
- **No backfill:** events received before a contract's first effective time are not evaluated.

### 4. Keys

- The key is the value at the rule's path in `data`: a string of 1 to 256 characters, or an integer in the
  signed 64-bit range. Anything else, or no value, counts as **missing**.
- **Exact comparison:** the key is encoded with its type and exact decimal value, so `7` and `"7"` differ,
  `7` and `7.0` are equal, and no large integer is rounded. Shared fixtures pin the encoding.
- **Hashing:** state keeps an HMAC-SHA-256 of the encoded key, never the key. The secret is random and
  belongs to the organization; the contract and rule IDs are part of the input. The hash cannot be reversed by
  trying likely order IDs or linked between organizations.
- **The secret** is created with the organization by the control API, and existing organizations get one in
  the migration. The evaluator may only read it. If it is missing, the message fails with
  `KEY_SECRET_MISSING`.
- **Results hold no hash.** The control API shows the key from the evidence's stored event. It therefore needs
  `events:read`, and the key disappears when the event is deleted after `EVENT_RAW_RETENTION_DAYS` (7).
- **State is removed** `EVENT_RAW_RETENTION_DAYS` after its instance's latest result, with its hashes.

### 5. State, evidence and locks

- **Key row:** one row per version, rule and key hash, created with `INSERT … ON CONFLICT DO NOTHING` and then
  locked `FOR UPDATE`. Every change for that key happens under this lock, including the sweep's, which reads
  the due time again under it.
- **Evidence:** under the key row, the rule's events, by record ID, event time, receipt time and `clock_skew`.
  Results are computed from this set, never from the order in which it was filled.
- **Bounded evidence:** an `aggregate_count` key keeps only events that can still matter to a window, and once
  it has failed it only counts. A `temporal_sequence` key keeps at most 1,000 events; beyond that its open
  instances become `indeterminate` with reason `LIMIT_REACHED`.
- Rows are locked in a fixed order.

### 6. Instances, cutoffs and late events

Every result belongs to an **instance**, and every instance has a **cutoff**, a receipt time computed only
from receipt times:

| Instance | Cutoff |
|---|---|
| `aggregate_count`: a key's events, from the first | The first time `t` at which `t` is an event's receipt time plus `window` plus the allowed lateness, and no later event of the key was received before `t` |
| `temporal_sequence`: one start event | The start event's receipt time, plus `within`, plus the allowed lateness |
| A correlation | The first time `t` at which `t` is an event's receipt time plus `EVALUATOR_CORRELATION_QUIET_SECONDS`, and no later event of the correlation was received before `t` |

- **On time:** evidence received at or before the cutoff. **Late:** evidence received after it.
- **The decision at the cutoff** uses on-time evidence only, so it does not matter whether a late event was
  processed before or after the sweep.
- **Late evidence** is applied after that decision, one event at a time in receipt order, under section 9.
- **Intervals:** windows and `within` are closed: events at 0 s and 10 s are in one 10 s window, and an end
  event exactly `within` after its start counts.

### 7. Outcomes

**`aggregate_count`:**
- `fail`: some closed period of `window` holds more on-time matching events than the operator allows. It may
  be recorded as soon as it is seen, because on-time evidence only grows, and it is never superseded.
- At the cutoff, if not failed: `pass` if no on-time event has `clock_skew`, otherwise `indeterminate`.

**`temporal_sequence`:**
- `indeterminate` at once: the start event has `clock_skew`.
- `pass`: an on-time end event of a listed type, with the same key and without `clock_skew`, has an event time
  from the start event's to `within` after it. It may be recorded as soon as it is seen.
- At the cutoff, if not decided: `indeterminate` if the only matching on-time end events have `clock_skew`,
  otherwise `fail`.

**Correlations:**
- A rule **starts** in a correlation when the correlation holds an event the rule concerns: a matching event
  for `aggregate_count`, a start event for `temporal_sequence`.
- **Missing keys:** events without a key open no key instance. A rule that started in a correlation only
  through such events gets one `indeterminate` result there, with reason `MISSING_KEY`.
- At the correlation's cutoff, each rule that never started in it gets `not_applicable` there.
  `not_applicable` describes a correlation; `pass` and `fail` describe a key.

**Dead letters:** a decision whose instance could include an unresolved dead letter of the organization,
of a type the rule concerns and received before the cutoff, is `indeterminate` with reason
`EVENT_DEAD_LETTERED`. Once the event is replayed and processed, the real decision supersedes it.

### 8. When a decision is made

The sweep decides an instance only when the organization's **watermark** has passed its cutoff:

- The watermark is the receipt time up to which every event of the organization has a `contract-evaluator`
  row in `processed_events` or in `evaluator_dead_letters`.
- It is never later than the database's clock minus 10 s. The gateway's request timeout is at most 5 s and
  its write transactions are limited in the database, so every event received before the watermark has been
  stored or refused.
- The sweep advances it from where it stopped, in receipt order, up to the first event that is in neither,
  using an index on `event_inbox (tenant_id, received_at)`. Each event is passed once.
- One organization's backlog therefore delays only that organization's decisions.
- If a decision still waits 15 minutes after its cutoff, it is recorded as `indeterminate` with reason
  `EVIDENCE_PENDING`, and the real decision supersedes it later.

### 9. Results and superseding

- **Insert-only:** results are never updated or deleted. Each has a sequence number, unique within its
  instance.
- **Late evidence** can only make a result more severe:
  - `aggregate_count`: `pass` or `indeterminate` is superseded by `fail`, and `pass` by `indeterminate`;
  - `temporal_sequence`: a late end event supersedes `fail` with `indeterminate`, reason `LATE_EVIDENCE`. The
    `fail` stays visible;
  - `not_applicable` is superseded by `indeterminate`, reason `LATE_EVIDENCE`, when a late event starts the
    rule in that correlation.
- `EVIDENCE_PENDING` and `EVENT_DEAD_LETTERED` are each superseded once by the real decision.
- **Determinism:** apart from those two waiting results, an instance's whole history depends only on its
  events and their receipt times. It has at most five results.
- **Counts** use the latest result of each instance.

### 10. Deadlines

- **`contract_deadlines`:** organization, ID, the state row it belongs to, its kind, cutoff, next check time,
  claim time, attempts and a parked flag. It holds no key and no event data.
  - Rows are inserted, moved and deleted only under their organization's context.
  - A composite foreign key ties each row to a state row of the same organization.
- **Claiming:** every `EVALUATOR_DEADLINE_POLL_MS` (1000), the evaluator claims rows across organizations whose
  next check time has passed and that are not parked, with `FOR UPDATE SKIP LOCKED`: at most 100 rows, and at
  most 20 from one organization. The same transaction sets the claim time 30 s ahead and adds one attempt.
- **Deciding:** for each row, a transaction under its organization locks the key row, reads the cutoff again,
  checks the watermark, and either decides and deletes the deadline, or sets the next check time, clears the
  claim and resets the attempts. Waiting is not a failure.
- **Failing:** a claim that expires is taken again. After 5 attempts the row is parked, counted in a metric and
  left out of claims; the runbook says how to release it.

### 11. Limits

- At most **50,000** keys, open instances and open correlations per contract version, together. Beyond that,
  new ones are not tracked: they are counted in the version's overflow counter, which the API and console show
  with reason `LIMIT_REACHED`.
- An event type may appear in at most 20 rules of an organization's current versions, checked when
  publishing, so one event causes bounded work.
- At most 20 evidence references per result, with the total count beside them.

### 12. Database role

`continuityos_evaluator`, checked at startup like the other Go programs' roles. `EVALUATOR_DATABASE_URL` joins
the secrets that the other Go programs refuse to start with.

| Table | Access | Tenant context |
|---|---|---|
| `event_inbox` | Read, including `data` | The message's organization |
| `contracts`, `contract_versions` | Read published versions | The message's organization |
| Key rows, evidence, correlations, watermarks, overflow counters | Read, insert, update, delete | The organization |
| `invariant_evaluations` | Read and insert | The organization |
| `evaluator_dead_letters` | Read, insert, delete | The organization |
| The organization's key secret | Read | The organization |
| `contract_deadlines` | Insert, update and delete under its organization. **Select claimable rows, and update the claim time, attempts and parked flag, across organizations** | Both |
| `processed_events`, `consumer_attempts` | Its own consumer's rows only | As the worker |

- **Cross-organization exception:** claiming. Two policies `TO continuityos_evaluator`, one `FOR SELECT` and
  one `FOR UPDATE`, both only while no tenant is set. Column grants limit the select to the organization, ID,
  times, attempts and parked columns, and the update to the claim time, attempts and parked flag. The catalog
  test checks the commands and names this exception, as it names the relay's.
- **Own records only:** `consumer_attempts` gains a consumer column in its primary key. One restrictive policy
  for every role maps the database role to its consumer name in `processed_events` and `consumer_attempts`, so
  neither program can skip, reset or fake the other's progress, and a future role gets no access by default.
  The worker's startup check of its grants changes with it.
- The evaluator decides nothing from the cross-organization read: it reads the state again under the
  organization's row-level security.

### 13. Metrics

- `continuity_contract_evaluations_total` and `continuity_invariant_violations_total`, labelled by result and
  severity only.
- `continuity_evaluation_duration_seconds`, the number of decisions waiting, the oldest watermark's age, and
  the number of parked deadlines.
- The consumer's lag and dead-letter metrics, as the worker's.
- **Difference from the specification:** section 17.1 also labels by contract and invariant ID. Those labels
  grow with every organization and contract, so they are left out; the results API gives those counts. The
  architecture page's table of differences records this.

## Consequences

### Positive

- Results depend only on the events and their receipt times. A backlog, a restart, a dead letter or the order
  of processing only delays them.
- One organization's backlog or poison message delays only its own decisions, and only until the message is
  dead-lettered.
- Every result, and every correction of one, stays visible with its evidence.
- Deciding reads no event data.

### Negative / trade-offs

- Results arrive at least 10 s after their cutoff.
- An organization with an unresolved dead letter gets `EVENT_DEAD_LETTERED` for the rules it could affect until
  the event is replayed.
- A producer's clock off by less than `INGEST_ALLOWED_CLOCK_SKEW_SECONDS` is trusted.
- An order whose events span correlations can be `not_applicable` in one of them.
- The gateway reads the database's clock for each request, in the query it already makes for the credential,
  and its request timeout can no longer exceed 5 s.

### Security and privacy

- The evaluator reads `data` one organization at a time and decides only under that organization's row-level
  security.
- Keys are stored only as keyed hashes in state that is removed after retention, and shown only to members with
  `events:read`, from events that still exist.
- Logs and dead letters carry record IDs, rule IDs, outcomes and fixed codes, never keys, event data or
  database error text.

### Data and compatibility

- New tables, an index on `event_inbox`, a consumer column in `consumer_attempts`, and a restrictive policy on
  `processed_events` and `consumer_attempts`.
- The gateway's receipt time comes from another clock; the stored column is unchanged.

### Operations and recovery

- Deleting the evaluator's consumer group makes it read the stream again; processed messages are skipped.
- The runbook covers `LIMIT_REACHED`, `EVIDENCE_PENDING`, `EVENT_DEAD_LETTERED`, parked deadlines and unreliable
  clocks.

### Cost

No new dependency or service. No change to the zero-spend policy.

## Validation plan

- **Engine scenarios,** without a database or Kafka. Each runs in every processing order and with the sweep at
  every point between messages, and must give the same results:
  - duplicates, gaps and windows that overlap, such as events at 0, 20 and 10 s with a 10 s window, and events
    exactly on a window's edge;
  - `clock_skew`, missing and mistyped keys, and integers beyond 2^53;
  - late events and the results that supersede them, and correlations that close and receive a late event;
  - an end event processed before its start event during an old version's drain;
  - every limit.
- **Database tests:**
  - an event not yet processed holds its organization's decisions, and only that organization's;
  - a dead-lettered event gives `EVENT_DEAD_LETTERED`, and its replay gives the real decision;
  - two evaluators on one key from two correlations record one `fail`;
  - a deadline sweep against an end event being processed;
  - waiting is not counted as an attempt, a failing deadline is parked, and a parked row is not claimed;
  - each role's grants, the named exception, and a forged deadline that pairs one organization with another's
    state row;
  - neither consumer can write the other's records;
  - an event received just after a publication is evaluated under the new version;
  - a missing key secret, and a planted key that never appears in logs or dead letters.
- **Kafka tests:** the evaluator killed between its commit and its offset commit records each result once, and a
  message slower than its time limit is dead-lettered instead of blocking its partition.
- **Gateway tests:** the receipt time follows the database's clock, and a request timeout above 5 s is refused.
- **Browser journey:** each outcome appears for the sample scenarios.
