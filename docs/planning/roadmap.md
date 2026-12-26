# Roadmap

Scope and exit criteria are in section 25 of the
[specification](../../PROJECT_SPEC.md).

| Milestone | Outcome | Status |
|---|---|---|
| 0 | Engineering foundation | Done |
| 1 | [Control plane](milestone-1-control-plane.md): sign-in, tenants, registry | Done |
| 2 | [Event ingestion](milestone-2-event-ingestion.md): agent credentials, ingestion gateway, Kafka, event explorer | Done |
| 3 | [Contract engine](milestone-3-contract-engine.md): contracts, versions, invariant evaluation | Planned |
| 4 | Incidents and evidence | |
| 5 | Safe failure experiments | |
| 6 | Recovery orchestration | |
| 7 | Local AI investigator | |
| 8 | Scale and resilience lab | |
| 9 | Azure preparation, documentation only | |

## Differences from the specification

| Specification | Here | Reason |
|---|---|---|
| Keycloak at `keycloak:8080` | `localhost:8081` | Port 8080 is the control API, and the browser cannot resolve `keycloak` |
| `DATABASE_URL` uses the main PostgreSQL user | Separate migration and application roles | The main user is a superuser and bypasses row-level security |
| Container hostnames in `.env.example` | `localhost` | Services run on the host during development |
| Runbooks in `docs/operations/runbooks/` | `docs/runbooks/` | Matches the documentation map in `CLAUDE.md` |

Milestone 1 adds more differences. They are listed in the
[control plane architecture](../architecture/control-plane.md#differences-from-the-specification).
Milestone 2's are in the [event ingestion architecture](../architecture/event-ingestion.md#differences-from-the-specification),
including the resolution of `payload` versus `data` and Apache Kafka in place of Redpanda.
The [Milestone 3 plan](milestone-3-contract-engine.md) resolves `maxDuplicatePayments`: it counts captures beyond the
first.

## Spec issues to resolve

| Issue | Resolve before |
|---|---|
| The recovery state machine lets policy skip approval, but approval is mandatory in the first release. | Milestone 6 |
| `EXPERIMENT_ALLOWED_ENVIRONMENTS` includes `local`, which ADR-0004 drops as an environment kind. | Milestone 5 |
| MinIO's community images and maintenance status need checking before it is adopted. | Milestone 4 |
