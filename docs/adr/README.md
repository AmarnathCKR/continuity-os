# Architecture decision records

Copy [`0000-template.md`](0000-template.md) to the next number, or run `/write-adr`. Use `Proposed`
until the decision is approved. Accepted ADRs are not rewritten; a new one supersedes them.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-monorepo-and-language-boundaries.md) | Monorepo and language boundaries | Accepted |
| [0002](0002-zero-cost-and-no-azure-deployment.md) | Zero cost and no Azure deployment | Accepted |
| [0003](0003-control-api-technology-stack.md) | Control API technology stack | Accepted |
| [0004](0004-tenant-isolation-and-api-routing.md) | Tenant isolation, authorization and API routing | Accepted |
| [0005](0005-authentication-and-browser-sessions.md) | Authentication and browser sessions | Accepted |

## Decisions still needed

| Decision | Needed before |
|---|---|
| Event envelope and broker | Milestone 2 |
| Outbox/inbox and delivery guarantees | Milestone 2 |
| Contract expression language | Milestone 3 |
| Temporal adoption point | Milestone 6 |
| Local AI boundary | Milestone 7 |
| Compose to Kubernetes | Milestone 8 |
