# ADR-0002: Zero cost and no Azure deployment

- Status: accepted
- Date: 2026-12-17

## Context

The project must add no cloud, hosting, API, AI or subscription charges. The available Azure
subscription is Pay-As-You-Go, which has no spending limit; budgets send alerts but do not stop
usage.

## Decision

- Create no Azure resources, including those with a free quota.
- Run all infrastructure locally. AI is optional, local through Ollama, and off by default.
- Keep `infrastructure/azure/` design-only.
- `make policy` and the pre-commit hook reject disabled guardrail settings, common provisioning
  commands in scripts, and known paid AI SDKs.

## Consequences

Scale results are limited to local hardware and must be reported that way. The policy check is a
pattern match that catches accidents. It cannot stop someone running a command by hand.

Lifting this decision requires a new ADR with an explicit budget.
