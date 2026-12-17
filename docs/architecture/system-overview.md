# Architecture overview

The target architecture is in section 6 of the
[specification](../product/continuityos-project-spec.md). This page describes what exists now.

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

Application services run on the host during development and connect through `localhost`.
