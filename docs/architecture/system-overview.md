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
- **Application role:** services use `continuityos_app`, which cannot bypass row-level security.
  Migrations use the superuser and grant that role the access it needs.
- **Token issuer:** Keycloak always issues tokens as `http://localhost:8081/realms/continuityos`,
  so the browser and the API see the same issuer.

- **Control API:** a skeleton with health checks, the standard error format, logs, traces and metrics.
  It does not use the database or Keycloak yet.

Application services run on the host during development and connect through `localhost`.
