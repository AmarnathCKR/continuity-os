---
paths:
  - "apps/**/*"
  - "services/**/*"
  - "agents/**/*"
  - "packages/**/*"
---
# Architecture rules
- Enforce dependency direction: domain/application logic must not depend on HTTP, database, queue, cloud SDK, or UI frameworks.
- Keep each service's ownership explicit: data owner, API owner, event owner, SLO, failure modes, and dependencies.
- Prefer modular monolith boundaries where distribution adds no operational value; split into deployable services only for an explicit scaling, isolation, or team-ownership reason.
- All cross-service communication must have a versioned contract, timeout, retry policy, idempotency behavior, and trace propagation.
- No synchronous distributed transaction across services. Use local transactions, outbox/inbox, sagas, and compensating actions where justified.
- Add an ADR before introducing a new infrastructure component, datastore, message broker, consistency model, or cross-service dependency.
- Avoid one-off frameworks and generic abstractions without at least two concrete use cases.
