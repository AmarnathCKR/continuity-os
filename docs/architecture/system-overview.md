# Architecture overview

The target architecture is in section 6 of the
[specification](../../PROJECT_SPEC.md). This page describes what exists now: the control plane of
Milestone 1 and the event ingestion of Milestone 2. Their designs are in
[control plane architecture](control-plane.md) and [event ingestion architecture](event-ingestion.md).

```mermaid
flowchart LR
  B[Browser] -- session cookie --> C[Console server :3000]
  B -- sign-in page --> KC[Keycloak :8081]
  C -- encrypted sessions --> REDIS[(Redis)]
  C -- code exchange, refresh --> KC
  C -- access token --> A[Control API :8080]
  A -- signing keys --> KC
  A -- continuityos_app --> PG[(PostgreSQL)]
  KC --> PG
  S[Application + SDK] -- agent token --> G[Ingestion gateway :8090]
  G -- continuityos_ingest --> PG
  R[Relay] -- continuityos_relay --> PG
  R --> K[Kafka :9092] --> W[Event worker]
  W -- continuityos_worker --> PG
```

- **PostgreSQL** holds two databases: `continuityos` and `keycloak`, each with its own role.
- **Database roles:** each service has a role of its own, and none can bypass row-level security.
  Migrations use `continuityos_migrator`, which owns the tables. The superuser only creates roles and
  databases.
- **Tenant isolation:** organization data is in the `continuityos` schema with forced row-level
  security. Queries return nothing unless the transaction sets its tenant. The one role that reads across
  organizations is the relay's: the queue and events' attributes, never their data
  ([ADR-0008](../adr/0008-agent-credentials-and-ingestion-security.md#5-database-roles)).
- **Token issuer:** Keycloak always issues tokens as `http://localhost:8081/realms/continuityos`,
  so the browser and the API see the same issuer.

### Control plane

- **Control API:** health checks, the standard error format, logs, traces and metrics.
  Users can create, list, read and rename organizations.
- **Authorization:** each request checks the caller's membership and role in the same transaction as
  its query. Changes also lock the membership, so access cannot be revoked halfway through.
- **Members:** owners and admins invite people by single-use link, change roles and disable members.
  Only owners manage owners, and an organization always keeps an active owner. An invitation works only
  for the signed-in user whose verified email it names.
- **Registry:** projects group systems, and systems have environments and services. Project and system
  slugs are unique within an organization and never change. An archived project or system keeps what
  it has but refuses additions, even when both happen at once. Environments cannot be `production`,
  a service links only to its own system's environments, and an organization has at most
  `TENANT_MAX_REGISTERED_SERVICES` services.
- **Retries:** every creation, from organizations to services, needs an `Idempotency-Key`
  header. A repeat with the same key returns the first result for 24 hours, and the same key with a
  different request is refused.
- **Audit:** organization, member and registry changes write an audit record in the same
  transaction. Nothing can read them through the API yet.
- **Sign-in:** the console server signs users in with Keycloak and keeps their tokens in Redis,
  encrypted. The browser holds only a session cookie and calls the API through the console, which
  refreshes tokens and checks CSRF on changes. The API verifies the access tokens and creates a user
  on their first request; `GET /api/v1/me` returns that user.
- **Console pages:** users create and switch organizations and register projects, systems,
  environments and services. Pages load data in the browser through the console server, with types
  generated from the OpenAPI document. Cached data is keyed by organization and dropped when the user
  leaves it.
- **Members and invitations:** owners and admins change roles, disable members and invite people,
  with a confirmation before anything hard to undo. An invitation link carries its token in the URL
  fragment. The console removes it from the address at once; a signed-out invitee's token is kept
  encrypted on the console server during sign-in and accepted there.

### Event ingestion

- **Agent credentials:** owners and admins create one for an environment, and optionally one service. Its
  token is shown once, only its hash is stored, and revoking it takes effect at once.
- **Ingestion gateway:** checks the token, the limits and every event, then stores the accepted ones
  before it answers. An event sent again is found and not stored twice.
- **SDK:** the TypeScript SDK sends events in batches, and sends them again under the same IDs when an
  answer is lost.
- **Relay and Kafka:** the relay publishes stored events, without their data, at least once. If Kafka is
  down, events wait in PostgreSQL and ingestion continues.
- **Event worker:** compares each message with the stored event and keeps a summary of each correlation.
  Repeats change nothing. What it cannot process goes to a dead-letter topic, and `make dlq-replay`
  sends it back.
- **Event explorer:** owners, admins, operators and engineers see events and timelines in the console.
  Everything a producer chose is shown as text only.

Application services run on the host during development and connect through `localhost`.
