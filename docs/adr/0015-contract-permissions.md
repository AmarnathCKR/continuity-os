# ADR-0015: Contract permissions

- Status: Accepted
- Date: 2026-12-26
- Decision owners: Repository owner
- Related issue/PR: Milestone 3, [task 01](../planning/milestone-3-contract-engine.md)
- Amends:
  - [ADR-0004](0004-tenant-isolation-and-api-routing.md), section 4: three permissions, and operator,
    engineer and viewer are no longer identical;
  - [ADR-0008](0008-agent-credentials-and-ingestion-security.md), section 4: the console's notice about
    roles.

## Context

Section 5 of the [specification](../../PROJECT_SPEC.md) describes the roles:

- owners and admins manage the organization;
- engineers edit draft contracts and run sandbox evaluations;
- operators run the platform;
- viewers see dashboards and incidents;
- auditors read audit records.

Until now, operator, engineer and viewer had the same permissions, apart from `events:read`, which viewers
lack ([ADR-0008](0008-agent-credentials-and-ingestion-security.md)). Contracts are the first feature that
treats them differently. On 2026-12-26 the repository owner chose to follow the specification: owners and
admins publish, engineers write drafts, and operators and viewers read.

Contract results contain keys taken from event data, such as an order ID ([ADR-0014](0014-contract-evaluation.md)).

## Decision drivers

- Publishing changes what the platform reports as a violation, so it needs the highest role below owner.
- People who write contracts should not need the right to publish them.
- Event data stays limited to roles with `events:read`.
- Permission checks stay in the API and the database, never only in the console.

## Considered options

- **As the specification says (chosen).** Engineers write, owners and admins publish, others read.
- **Owners and admins only.** Simpler, but engineers could not prepare contracts, and the role names would
  keep meaning nothing.

## Decision

### 1. Permissions

Added to the [ADR-0004 matrix](0004-tenant-isolation-and-api-routing.md#4-permissions):

| Permission | owner | admin | operator | engineer | viewer | auditor |
|---|---|---|---|---|---|---|
| `contracts:read` | yes | yes | yes | yes | yes | |
| `contracts:write` | yes | yes | | yes | | |
| `contracts:publish` | yes | yes | | | | |

- `contracts:read`: contracts, their versions, comparisons, and result counts per rule and outcome.
- `contracts:write`: create contracts, save drafts and validate documents.
- `contracts:publish`: publish a version. It is the only way a contract starts to be evaluated.
- **Results with keys:** lists of evaluations, and one evaluation with its evidence, need `contracts:read`
  **and** `events:read`. A viewer therefore sees how many results each rule has, but no keys or evidence.
- **Auditors** gain nothing yet. They gain audit access when an audit API exists.

### 2. Enforcement

- The control API checks the permission in the authorized transaction, as for every route
  ([ADR-0004](0004-tenant-isolation-and-api-routing.md)). Another organization's contract is 404.
- Only `continuityos_app` may write contracts. A trigger refuses any change to a published version,
  whatever the role.
- Every draft save writes an audit record with its author. Publishing names the checksum the publisher
  reviewed, so an engineer's later change cannot be published unseen, and its audit record holds the
  checksum, the draft's last author and the publisher ([ADR-0013](0013-contracts.md), section 5).

### 3. Console notice

When a role is chosen, the console now describes each role's access instead of saying that operator and
engineer are identical.

## Consequences

### Positive

- The role names gain meaning: engineers prepare contracts, owners and admins decide what is in force.
- Event data reaches no new role.

### Negative / trade-offs

- An engineer must ask an owner or admin to publish.
- Operators cannot change contracts, even during an incident.

### Security and privacy

- Keys from event data are shown only with `events:read`.
- A member removed from the organization loses access at the next request, as before.

### Data and compatibility

- Existing roles keep every permission they had. Only new permissions are added.

### Operations and recovery

- None.

### Cost

None.

## Validation plan

- Every route is tested with every role, and with a member of another organization.
- An engineer can save and validate a draft but gets 403 when publishing.
- A draft changed after an admin reviewed it gives 409 when the admin publishes.
- A viewer gets result counts but 403 for lists and evidence.
- The browser journey shows an engineer's draft published by an admin.
