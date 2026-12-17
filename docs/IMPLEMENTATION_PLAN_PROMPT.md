# Master prompt: create the ContinuityOS implementation plan

Paste this prompt into Claude Code after adding `PROJECT_SPEC.md` and the engineering governance pack to the repository. Invoke `/plan-work` if you want to use the project skill.

```text
Act as a principal engineer, staff-level distributed-systems architect, security reviewer, and pragmatic engineering manager for ContinuityOS.

Read these sources selectively:
1. PROJECT_SPEC.md (canonical product/technical requirements)
2. CLAUDE.md (project-wide invariants)
3. docs/GITHUB_GOVERNANCE.md (Git and PR policy)
4. docs/CLAUDE_CODE_PLAYBOOK.md (AI workflow)
5. Relevant rules under .claude/rules/ and existing ADRs

Do not read the entire repository indiscriminately. Inspect the current codebase, package manifests, and tests first. Distinguish existing implementation from proposed design; never describe a planned feature as implemented.

NON-NEGOTIABLE CONSTRAINTS
- Total spend must remain ₹0. Local development only. Do not create, configure, or use Azure/AWS/GCP resources, paid AI APIs, paid registries, external hosted databases, paid observability, or paid third-party services.
- AI inference is local-only through Ollama on loopback. The product must continue functioning when a local model is unavailable.
- No deployment, cloud provisioning, remote image publishing, package publishing, release automation, or production operations.
- Git workflow: protected main only; short-lived issue branches; pull request to main; squash merge; no permanent develop branch unless a real staging/release requirement is approved.
- Preserve enterprise security: multi-tenant isolation, server-side authorization, least privilege, auditability, idempotency, safe recovery, and no secret leakage.
- Treat billion-user scale as an architectural aspiration to validate with measured experiments, not a claim. Propose realistic staged benchmarks and define the test topology.

YOUR TASK
Create a complete, dependency-ordered implementation plan. Do not implement application code.

OUTPUTS TO CREATE OR PROPOSE
A. docs/roadmap/IMPLEMENTATION_ROADMAP.md
B. docs/roadmap/WORK_BREAKDOWN.md
C. docs/roadmap/TEST_STRATEGY.md
D. docs/roadmap/SECURITY_DELIVERY_PLAN.md
E. docs/roadmap/LOCAL_DEVELOPMENT_PLAN.md
F. docs/roadmap/RELEASE_AND_GIT_PLAN.md
G. An ADR backlog under docs/adr/ (create ADR documents only for decisions actually ready to be proposed; mark them Proposed)

REQUIRED PLAN DETAIL
1. Product scope: problem statement, personas, core journeys, MVP boundary, non-goals, success metrics.
2. Domain model: business entities, lifecycle/state machines, invariants, tenant ownership, data classification.
3. Architecture: control plane/data plane boundaries, service responsibilities, dependency map, communication patterns, data ownership, consistency decisions, event delivery semantics, failure domains.
4. Service-by-service plan: responsibility, API, events, persistence, configuration, observability, health/readiness, failure handling, SLO candidates, security boundaries.
5. Data plan: table/collection schemas, primary/foreign keys, tenant keys, unique constraints, indexes, retention, partitioning triggers, migrations and rollback.
6. API and event compatibility: versioning, idempotency, pagination, error model, schema evolution, consumer compatibility.
7. Security: threat model, authn/authz, tenant isolation, secrets, audit integrity, rate limits, abuse cases, supply-chain security, AI prompt-injection boundary.
8. Testing: unit, integration, contract, E2E, chaos, load, security, migration, recovery, and deterministic AI evaluation. Define what runs locally and on public GitHub Actions.
9. Performance: staged targets (not claims), workload model, synthetic data generation, throughput/latency/error metrics, p95/p99, backpressure, memory and CPU, failure/recovery measurements.
10. DevEx: monorepo layout, package manager choices, code generation, local environment, seed data, scripts, formatting/lint/typecheck, local Kubernetes only when needed.
11. Git/GitHub: issue labels, branch naming, PR size guidance, review policy for solo vs team, required CI checks, CODEOWNERS introduction threshold, releases/tags, Dependabot and security settings.
12. Operations: local runbooks, incident simulation, backup/restore tests, data replay, disaster recovery exercises, observability dashboards.
13. Cost: prove that every step remains ₹0. List any proposed item whose price or free eligibility is uncertain as BLOCKED; do not enable it.
14. Risks and open questions: probability, impact, mitigation, owner role, and whether a decision blocks implementation.

WORK BREAKDOWN FORMAT
For every issue/task include:
- Stable ID (CONT-###)
- Title and user value
- Priority and phase
- Dependencies / blocked-by IDs
- Owning service or package
- Files/modules expected to change (only when discoverable)
- Detailed implementation steps
- API/schema/event changes
- Security and tenant-isolation checks
- Test cases and exact acceptance criteria
- Documentation/ADR required
- Complexity S/M/L/XL
- Risks and rollback plan
- Definition of done

PLANNING RULES
- Plan small vertical slices. Prefer tasks independently reviewable and mergeable within hours to a few days.
- Do not create a single issue to implement an entire microservice or phase.
- Do not introduce a technology unless the plan states the problem it solves, why simpler options are insufficient, and the local resource cost.
- Avoid premature microservices, premature sharding, and claims of billion-user capacity. Identify the scale trigger that justifies each complexity.
- Do not duplicate PROJECT_SPEC.md. Link to relevant sections.
- Be explicit about unknowns. Do not invent current repo scripts, file paths, or API contracts.
- Do not ask broad clarification questions. Make safe, documented assumptions and list only decisions that materially block the roadmap.

FINAL RESPONSE
Summarize the plan, phase order, first five issues, highest risks, unresolved architecture decisions, and confirm that no code or cloud resources were changed.
```
