# Architecture decision records

Copy [`0000-template.md`](0000-template.md) to the next number, or run `/write-adr`. Use `Proposed`
until the decision is approved. Accepted ADRs are not rewritten; a new one supersedes them.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-monorepo-and-language-boundaries.md) | Monorepo and language boundaries | Accepted |
| [0002](0002-zero-cost-and-no-azure-deployment.md) | Zero cost and no Azure deployment | Accepted |

## Decisions still needed

| Decision | Needed before |
|---|---|
| Control API framework: NestJS or Fastify | Milestone 1 |
| Tenant isolation and row-level security | Milestone 1 |
| Event envelope and broker | Milestone 2 |
| Outbox/inbox and delivery guarantees | Milestone 2 |
| Contract expression language | Milestone 3 |
| Temporal adoption point | Milestone 6 |
| Local AI boundary | Milestone 7 |
| Compose to Kubernetes | Milestone 8 |
