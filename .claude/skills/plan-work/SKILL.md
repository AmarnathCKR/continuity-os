---
name: plan-work
description: Create a bounded, testable implementation plan from a ContinuityOS requirement or issue.
disable-model-invocation: true
---
# Plan a work item

1. Inspect `git status --short`, the issue text, relevant service/package files, tests, `PROJECT_SPEC.md` sections, and relevant ADRs. Do not read the entire repository by default.
2. Restate the user outcome and explicit non-goals in 3–6 bullets.
3. Identify affected services, data stores, events, APIs, tenants/security boundaries, UI surfaces, and operational concerns.
4. Search for existing utilities, types, tests, and patterns before proposing new ones.
5. Produce a dependency-ordered plan with tasks small enough to review independently. Each task must have: files/areas, implementation notes, test plan, acceptance criteria, and risk.
6. Identify required ADRs, schema/API/event compatibility changes, migration/rollback needs, observability, and documentation.
7. Estimate complexity as S/M/L/XL and state assumptions. Do not invent time estimates or performance numbers.
8. Identify unknowns that require a decision. Make a conservative recommendation; ask only for a decision that materially blocks the design.
9. Do not edit application code. You may create/update planning documents only when explicitly requested.
10. Return: summary, scope/non-goals, architecture sketch, task list, test matrix, risks, decisions, and definition of done.

Keep output concise but sufficiently precise for another engineer to execute. Reference files and line ranges rather than reproducing large source excerpts.
