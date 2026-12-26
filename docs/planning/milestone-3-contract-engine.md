# Milestone 3 plan: contract engine

Status: proposed. Application code waits for the gate below.

**Outcome:** a team publishes a versioned contract for its order checkout. ContinuityOS checks every checkout against
it and records `pass`, `fail`, `indeterminate` or `not_applicable`, with the events that prove the result. A valid
checkout passes, a duplicate payment fails, and missing evidence gives `indeterminate`. Exit criteria are in section 25
of the [specification](../../PROJECT_SPEC.md).

Covers CON-001 to CON-006 and CON-009, and parts of CON-007 (time-window rules) and CON-008 (late-arriving events).
The decisions below are made in ADR-0013 to ADR-0015, written in task 01.

## Not included

- CEL expressions and state-transition rules. Their names, `expression` and `state_transition`, are reserved and refused
  with a clear code.
- Evaluating `objectives`. They are validated, stored and shown.
- Incidents, alerts and notifications (Milestone 4), and recovery (Milestone 6)
- Contract templates (CON-010), and ordering rules per aggregate (the rest of CON-008)
- Evaluating events received before a version was published, and evaluating history again under a new version
- Archiving or pausing a contract. A new version can change its rules
- A YAML editor with highlighting: the console uses a plain text area with the server's error positions
- A retention job for evaluation results

## How it works

```mermaid
flowchart LR
  U[Console] --> A[Control API<br/>contracts, results]
  A -- continuityos_app --> P[(PostgreSQL)]
  K[Kafka<br/>continuity.events.v1] --> E[Contract evaluator<br/>Go, own consumer group]
  E -- continuityos_evaluator<br/>one organization at a time --> P
  E -. what it cannot process .-> D[continuity.events.dlq.v1]
```

- **Contracts** are YAML or JSON documents, checked against a published JSON Schema and stored in a normalized form.
  A draft version can change; a published version cannot. The latest published version is the one in force.
- **Contract identity:** a contract is its project and `metadata.name`, and its target cannot change between versions.
  The server numbers versions 1, 2, 3, and a document's `metadata.version` must match the version it is saved as. A
  version's checksum is the SHA-256 of its normalized form. Publishing a version that is already published changes
  nothing.
- **The evaluator** is a second program in `services/event-worker`, with its own consumer group and database role. It
  shares the worker's consumer, which task 06a makes reusable: offsets after the transaction, dead letters, crash-loop
  protection. Each message only says that an event is stored; the evaluator reads the event, including its `data`,
  from PostgreSQL.
- **Deadlines** are kept in PostgreSQL, not in memory, so a restart loses none. The deadline table holds IDs and due
  times only, never keys or event data. The evaluator reads it across organizations, as the relay reads its queue. It
  then reads the rule's state again under that organization's row-level security, and decides there.

### Rule types and outcomes

| Rule | Checked per | `pass` | `fail` | `indeterminate` |
|---|---|---|---|---|
| `aggregate_count` | Value of its key, such as `data.orderId` | No period of `window` holds more matching events than allowed, once the last one's window and the allowed lateness are over | A period of `window` holds more matching events than allowed. Final at once: a count only grows | A matching event lacks the key, or its producer's clock was flagged unreliable |
| `temporal_sequence` | Each start event | An end event with the same key happens within `within` | At the deadline, `event_inbox` holds no such end event | The start event lacks the key, its clock was flagged unreliable, or it arrived after its own deadline |

- **Event time decides** whether events fall inside a window, so the order of arrival does not matter.
- **Deadlines run on the gateway's clock:** a check is due at the start event's `received_at`, plus `within`, plus the
  allowed lateness. A producer's clock cannot make it early.
- **A missing event is looked up, not inferred.** At the deadline the evaluator searches `event_inbox` itself, under the
  organization, for an end event of the right type and time, using the existing type and time index, and compares its
  key. A backlog in the relay or in Kafka therefore cannot cause a false `fail`. The allowed lateness (30 s by default)
  must exceed the gateway's request timeout (5 s).
- **Late events add results; they never edit them.** Results are insert-only. If an event received after a decision
  would change it, the evaluator records a new result that supersedes the old one, and both stay visible. Examples: a
  second capture after `pass`, or an end event delayed by a producer's retries or an outage after `fail`. Outcomes
  rank `fail`, then `indeterminate`, then `pass`, and `indeterminate` is final only when its window closes.
- **Producer clocks** off by less than the gateway's allowance (`INGEST_ALLOWED_CLOCK_SKEW_SECONDS`, 300) are not
  flagged, so a rule can misjudge an event that close to the edge of its window. The runbook says so.
- **`not_applicable`:** a correlation is closed when no event has arrived for it for
  `EVALUATOR_CORRELATION_QUIET_SECONDS` (300). Each rule that never started for that correlation is then recorded as
  `not_applicable` for it, for example for an order that is created and then fails without a capture.
- **Concurrent updates:** one order ID can appear in several correlations, which Kafka may give to different
  evaluators. Each update first locks the state row of its version, rule and key. Results are unique per rule instance
  and sequence number, and the deadline sweep checks again under that lock.
- **A new version** applies to rules that start after it is published. Rules already in progress finish under the
  version they started with.

### Permissions

Added to the [ADR-0004 matrix](../adr/0004-tenant-isolation-and-api-routing.md#4-permissions) and
[ADR-0008's](../adr/0008-agent-credentials-and-ingestion-security.md#4-permissions), by ADR-0015:

| Permission | owner | admin | operator | engineer | viewer | auditor |
|---|---|---|---|---|---|---|
| `contracts:read` | yes | yes | yes | yes | yes | |
| `contracts:write` (drafts, validation) | yes | yes | | yes | | |
| `contracts:publish` | yes | yes | | | | |

- **Results** store record IDs and a hash of the key, never the key itself. The key, such as an order ID, is read from
  the event when a result is shown, so it needs `events:read` and disappears with the event after
  `EVENT_RAW_RETENTION_DAYS` (7). Viewers see how many results each rule has, without keys.
- **Console notice:** it changes, because operator, engineer and viewer are no longer identical.

## Gate before application code

- [ ] ADR-0013, ADR-0014 and ADR-0015 accepted by the repository owner
- [ ] Tasks and acceptance criteria below approved
- [ ] The new dependency approved: [`yaml`](https://www.npmjs.com/package/yaml) for TypeScript (ISC, no dependencies)
- [x] Local-only, zero-cost development confirmed

## Tasks

Each task is one branch and one pull request. Every task must also pass `make check`.

| ID | Task | Size | Needs |
|---|---|---|---|
| 01 | Architecture decisions | S | – |
| 02 | Contract schema package: JSON Schema, parser, normalizer, fixtures | M | 01 |
| 03 | Contract tables, the evaluator's database role and permissions | M | 01 |
| 04 | Contracts API: drafts, validation, publishing, versions | M | 02, 03 |
| 05 | Evaluation engine: rule logic over stored events | M | 02 |
| 06a | Make the worker's consumer reusable | S | 03 |
| 06b | Contract evaluator program | L | 05, 06a |
| 07 | Results API | S | 03 |
| 08 | Console: contracts and results | L | 04, 07 |
| 09 | Sample scenarios and the order-checkout contract | S | 04 |
| 10 | End-to-end journey and documentation | M | 06b, 08, 09 |

### 01. Architecture decisions

- **ADR-0013, contracts:** document format and its YAML subset, normalization, contract identity and versions, target
  resolution, limits, the rule types of this milestone, and the meaning of `maxDuplicatePayments`.
- **ADR-0014, evaluation:** the evaluator, its role and consumer group, deadlines, outcomes and how later results
  supersede them, lateness, unreliable clocks, closed correlations, locking, idempotency, evidence, key storage and
  metrics.
- **ADR-0015, permissions:** the table above. It amends ADR-0004.
- Reviewed by the security and code reviewers, and accepted by the repository owner.

### 02. Contract schema package

Areas: `packages/contract-schema`.

- **Schema:** a JSON Schema for `continuityos.io/v1alpha1` is the published contract.
- **Parser:** YAML 1.2's core schema only. Aliases, tags other than the core ones, and repeated keys are refused, and
  so are documents over the size limit. JSON goes through the same parser and limits, so repeated keys are refused
  there too.
- **Errors:** each problem has a code, a path in the document, and a line and column.
- **Normalization:** paths written as `payload.…` are stored as `data.…`, durations as milliseconds, and members in a
  fixed order. The SHA-256 of the normalized form is the version's checksum.
- **Fixtures:** valid and invalid documents, each with its expected result, covering every rule of the schema, every
  limit and the reserved rule types. Task 05's Go decoder reads the same normalized fixtures.

### 03. Contract tables, the evaluator's role and permissions

Areas: control API migration, `infrastructure/compose/postgres`, permissions, catalog test.

- **Tables:** contracts and their versions, evaluation state, deadlines and results. A trigger refuses any change to a
  published version, and results are insert-only, unique per rule instance and sequence number.
- **Role:** `continuityos_evaluator` reads one organization's events, including `data`, and its published contracts. It
  writes evaluation state and results, and its own rows in `processed_events` and `consumer_attempts`, under its own
  consumer name. It is checked at startup like the other Go programs' roles, and `EVALUATOR_DATABASE_URL` joins the
  secrets that the other Go programs refuse to start with.
- **Deadline table:** IDs and due times only. A row is inserted only under its organization's context and refers to its
  state row by organization and ID.
- **Cross-organization exception:** the evaluator may select due rows across organizations and update the claim column,
  and nothing else. The catalog test names this exception, as it names the relay's.
- **Permissions:** every role is tested against the three new permissions.

### 04. Contracts API

Areas: `services/control-api` `modules/contracts`, OpenAPI, API client.

- **Routes:** under `/organizations/{org}/contracts`: list and create; read a contract; list, read and save draft
  versions; validate a document without saving it; publish a version.
- **Drafts:** saving needs the draft's revision number, so two editors cannot overwrite each other unnoticed.
- **Publishing:** it resolves the target's project, system and environment to registered IDs, freezes the version and
  writes an audit record. An unknown target, or an environment that is not of kind `sandbox`, `development` or `test`,
  gives 422 with the field. Publishing twice changes nothing.
- **Limits:** `TENANT_MAX_ACTIVE_CONTRACTS` (100) published contracts per organization, counted under the organization
  lock.
- **Tenancy:** another organization's contract is 404, and every role is tested against every route.

### 05. Evaluation engine

Areas: `services/event-worker` (a package without a database or Kafka).

- **Logic only:** given a contract, stored events and the time, it returns each outcome and its evidence. It decides
  nothing from the order in which events were given.
- **Scenarios:** shared fixtures of event sequences and expected outcomes, covering duplicates, gaps, late events and
  the results that supersede, equal times, unreliable clocks, missing keys and closed correlations.
- **Keys:** paths into `data` are bounded in depth and length, and a key that is not text or a number counts as
  missing.

### 06a. Make the worker's consumer reusable

Areas: `services/event-worker`.

- **Parameters:** the role, consumer name and group, now constants in the worker, are given by each program.
- **Replay:** `make dlq-replay` learns the evaluator's reason codes.
- **No change in behaviour:** the worker's tests pass unchanged.

### 06b. Contract evaluator program

Areas: `services/event-worker` (`cmd/evaluator`), `make evaluator`, settings.

- **Consumer:** group `continuityos-event-evaluator`, with the shared offset handling, dead letters and crash-loop
  protection.
- **Per message:** in one transaction it sets the tenant, reads the stored event, locks and updates each rule it
  concerns, records results, and marks the message processed. A repeat changes nothing.
- **Deadlines:** due ones are claimed with `FOR UPDATE SKIP LOCKED`, so several evaluators never decide one twice.
- **Races:** tests run two evaluators on one key from two correlations, and a deadline sweep against an end event that
  is being processed.
- **Metrics:** `continuity_contract_evaluations_total`, `continuity_invariant_violations_total` and
  `continuity_evaluation_duration_seconds`, labelled by result and severity only. The specification's contract and
  invariant labels are left out, because they grow with every organization; the Results API gives those counts.
- **Where tests run:** database tests run in CI, Kafka tests in `make test-events`. A test kills the evaluator between
  its commit and its offset commit.

### 07. Results API

Areas: `services/control-api`.

- **Routes:** counts per contract, rule and outcome (`contracts:read`); a list of evaluations with filters, and one
  evaluation with its evidence (`contracts:read` and `events:read`).
- **Evidence:** record IDs that the event explorer opens. Lists are paged with signed cursors.

### 08. Console: contracts and results

Pages: contract list and editor, publishing and version comparison (08a); results (08b).

- **Editor:** a text area. Validation shows each error with its line and column. Publishing asks for confirmation and
  shows the target and the rules.
- **Comparison:** two versions side by side, with added, removed and changed rules.
- **Outcomes:** `pass`, `fail`, `indeterminate` and `not_applicable` differ in colour and in words.
- **Evidence** opens the events and the correlation's timeline.
- **States and keyboard:** as in Milestone 2. Cache keys contain the organization ID.

### 09. Sample scenarios and the order-checkout contract

Areas: `apps/sample-commerce`, `contracts/`, seed.

- **Contract:** `contracts/order-checkout.contract.yaml` holds `payment-at-most-once` and
  `paid-order-reaches-terminal-state`, written for the events the sample shop sends.
- **Scenarios:** `make simulate SCENARIO=…` with `valid` (the default), `duplicate-payment`, `missing-completion`,
  `missing-order-id` and `no-payment`. A duplicate payment is a second capture with its own event ID, not a retry.
  `no-payment` creates an order that fails without a capture, so the shop learns to send `order.failed`.
- **Seed:** `make seed` publishes the contract.

### 10. End-to-end journey and documentation

- **Browser test:**
  1. An engineer saves a draft. An admin publishes it. The test's contract has short windows (10 s, with 6 s of
     lateness) and the test lowers the quiet period, so every result arrives within about a minute.
  2. The shop sends one checkout of each scenario.
  3. Every rule of the valid checkout shows `pass`. The others show `fail` with the two captures as evidence, `fail`
     for the missing step, `indeterminate` for the missing order ID, and `not_applicable` for the order without a
     payment.
- **Open rules** appear as open, with the time at which they will be decided.
- **Refusals:** an engineer cannot publish, a viewer sees counts but no keys, and an outsider gets 404.
- **Docs:** README, runbook, threat model, roadmap, OpenAPI and the contract schema match the result. The architecture
  page's table of differences from the specification gains the metric labels.

## Test coverage

| Concern | Unit | Integration (CI) | Local only | Browser |
|---|---|---|---|---|
| Contract documents and validation | 02 | 04 | – | 08 |
| Versions and immutability | – | 03, 04 | – | 08 |
| Permissions and tenant isolation | – | 03, 04, 06b, 07 | 06b | 10 |
| Rule outcomes and timing | 05 | 06b | – | 10 |
| Repeats, crashes, races and late events | 05 | 06b | 06b | – |
| Untrusted text in contracts and results | 02 | 04, 07 | – | 08 |

## Configuration changes

| Setting | Task |
|---|---|
| `EVALUATOR_DB_PASSWORD`, `EVALUATOR_DATABASE_URL` | 03 |
| `TENANT_MAX_ACTIVE_CONTRACTS` (100) starts being read | 04 |
| `EVALUATOR_CONSUMER_GROUP` (`continuityos-event-evaluator`), `EVALUATOR_MAX_ATTEMPTS` (5), `EVALUATOR_DEADLINE_POLL_MS` (1000), `EVALUATOR_CORRELATION_QUIET_SECONDS` (300) | 06b |

## Rollback

Milestone 3 adds tables, a role and a program, and changes no existing data. Until it ships, revert the pull request and
run each migration's `down`. Deleting the evaluator's consumer group makes it read the stream again, and processed
messages are skipped.

## Risks

| Risk | Treatment |
|---|---|
| False violations from late events or wrong clocks | Deadlines run on the gateway's clock, missing events are looked up in `event_inbox`, and a late event adds a result that supersedes the wrong one |
| A second cross-organization reader | It selects only due times and IDs and updates one claim column. The catalog test names it |
| Keys outliving the events they came from | Results keep record IDs and a key hash. Keys are read from the event when shown, with `events:read`, and are never logged or used as labels |
| Two evaluators deciding one rule | A lock on the rule's state row, unique results, and a second check by the deadline sweep |
| Hostile YAML | Core schema only, no aliases or custom tags, a size limit, and fixtures for each |
| Many open rules for one organization | Limits per contract on keys and open deadlines, refused with a clear code |
| A version published while rules are in progress | Each rule finishes under the version it started with |

## Decisions made at the gate

Answered on 2026-12-26:

- **Rule types:** count and sequence rules only. CEL and state-transition rules come later, each with its own ADR.
- **Missing step:** an end event that has not arrived by the deadline and the allowed lateness is a `fail`.
- **Roles:** as the specification says. Owners and admins publish, engineers write drafts, operators and viewers read.
- **Event data:** the evaluator reads events, including `data`, one organization at a time.

Proposed here, and settled in the ADRs:

- **`maxDuplicatePayments`** counts captures beyond the first, so 0 means at most one. This resolves the roadmap's
  open issue.
- **No backfill:** a version applies to events received after it is published.
- **Targets** are written with registered names and stored as IDs. As the specification says, the environment must be of
  kind `sandbox`, `development` (the specification's "local") or `test`, so `staging` is refused.

## Unresolved decisions

None.
