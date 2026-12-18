# Architecture overview

The target architecture is in section 6 of the
[specification](../../PROJECT_SPEC.md). This page describes what exists now. The planned Milestone 1
design is in [control plane architecture](control-plane.md).

```mermaid
flowchart LR
  DEV[Developer machine] --> PG[(PostgreSQL)]
  DEV --> REDIS[(Redis)]
  DEV --> KC[Keycloak]
  KC --> PG
```

- **PostgreSQL** holds two databases: `continuityos` and `keycloak`, each with its own role.
- **Database roles:** services use `continuityos_app`, which cannot bypass row-level security.
  Migrations use `continuityos_migrator`, which owns the tables. The superuser only creates roles and
  databases.
- **Tenant isolation:** organization data is in the `continuityos` schema with forced row-level
  security. Queries return nothing unless the transaction sets its tenant.
- **Token issuer:** Keycloak always issues tokens as `http://localhost:8081/realms/continuityos`,
  so the browser and the API see the same issuer.

- **Control API:** a skeleton with health checks, the standard error format, logs, traces and metrics.
  Users can create, list, read and rename organizations.
- **Authorization:** each request checks the caller's membership and role in the same transaction as
  its query. Changes also lock the membership, so access cannot be revoked halfway through.
- **Members:** owners and admins invite people by single-use link, change roles and disable members.
  Only owners manage owners, and an organization always keeps an active owner. An invitation works only
  for the signed-in user whose verified email it names.
- **Registry:** projects group systems. Slugs are unique within an organization and never change.
  Archiving a project keeps its systems but refuses new ones, even when both happen at once.
- **Retries:** creating an organization, invitation, project or system needs an `Idempotency-Key`
  header. A repeat with the same key returns the first result for 24 hours, and the same key with a
  different request is refused.
- **Audit:** organization, member and registry changes write an audit record in the same
  transaction. Nothing can read them through the API yet.
- **Sign-in:** the API verifies Keycloak access tokens and creates a user on their first request.
  `GET /api/v1/me` returns that user. There are no sign-in pages yet.

Application services run on the host during development and connect through `localhost`.
