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
| [0006](0006-event-envelope.md) | Event envelope | Accepted |
| [0007](0007-ingestion-architecture-and-delivery.md) | Ingestion architecture and delivery guarantees | Accepted |
| [0008](0008-agent-credentials-and-ingestion-security.md) | Agent credentials and ingestion security | Accepted |
| [0009](0009-failed-authentication-limit.md) | Failed-authentication limit without lockouts (amends 0008) | Accepted |
| [0010](0010-gateway-json-tokenizer.md) | The gateway's own JSON tokenizer (amends 0007) | Accepted |
| [0011](0011-fair-share-newcomer.md) | Fair share leaves room for a newcomer (amends 0008) | Accepted |
| [0012](0012-concurrent-requests-per-organization.md) | Cap concurrent requests per organization (amends 0008) | Accepted |
| [0013](0013-contracts.md) | Contracts | Proposed |
| [0014](0014-contract-evaluation.md) | Contract evaluation (amends 0007 and 0008) | Proposed |
| [0015](0015-contract-permissions.md) | Contract permissions (amends 0004 and 0008) | Proposed |

## Decisions still needed

| Decision | Needed before |
|---|---|
| Expression rules (CEL) and state-transition rules | The milestone that adds them |
| Temporal adoption point | Milestone 6 |
| Local AI boundary | Milestone 7 |
| Compose to Kubernetes | Milestone 8 |
