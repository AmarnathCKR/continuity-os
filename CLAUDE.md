# ContinuityOS — Claude Code project instructions

## Mission
Build ContinuityOS as a reliable, secure, observable, multi-tenant business-continuity platform. The canonical requirements are in `PROJECT_SPEC.md`; consult only the sections relevant to the current task.

## Non-negotiable invariants
- Zero-spend policy: local development only. Never provision, deploy, publish, or push to cloud services. No Azure/AWS/GCP resources, paid APIs, paid AI inference, paid registries, or subscriptions.
- Use local AI only (Ollama on loopback); the application must still work when local AI is unavailable.
- Never expose secrets, credentials, real personal data, tokens, or `.env` contents. Use `.env.example` with placeholders.
- Do not claim a test, build, benchmark, scan, or deployment succeeded unless you actually ran it and observed success.
- Do not invent existing files, APIs, schemas, package scripts, environment variables, or benchmark results. Inspect the repository first.
- Preserve tenant isolation, authorization checks, auditability, idempotency, and safe failure behavior across every change.

## Working method
1. Inspect `git status`, the relevant source, tests, and relevant spec/ADR sections before editing.
2. For multi-step work, invoke `/plan-work`; for implementation, use `/implement-issue` and keep to one approved issue/slice.
3. Prefer the smallest coherent change. Avoid unrelated refactors, speculative abstractions, duplicate utilities, and unnecessary dependencies.
4. Add or update tests with behavior changes. Run the narrowest relevant tests first, then typecheck/lint/build as appropriate.
5. Review your diff for security, tenant isolation, data migrations, compatibility, and accidental scope changes.
6. Report files changed, commands run, outcomes, limitations, and any follow-up issue. Be concise.

## Repository and Git policy
- `main` is protected and is the only permanent development branch initially. Never commit or push directly to `main`.
- Create short-lived branches from current `main`: `feat/CONT-123-description`, `fix/CONT-123-description`, `docs/...`, `test/...`, `refactor/...`, `chore/...`, or `security/...`.
- Every change must go through a pull request to `main`. Use Conventional Commits and squash merge. Delete the merged feature branch.
- Never force-push, rewrite shared history, create/delete tags, merge a PR, or push remotely without explicit user authorization.
- Do not create a permanent `dev`/`develop` branch unless an actual staging/release workflow is approved and documented.

## Architecture and coding
- Prefer clear module boundaries and explicit contracts. Keep business logic independent from transport, persistence, cloud SDKs, and framework details.
- Validate all external input at trust boundaries. Use typed errors and a consistent error envelope; never leak stack traces or secrets to clients.
- Design event consumers for at-least-once delivery: idempotency keys, deduplication, bounded retries, dead-letter handling, and observable replay.
- Use explicit tenant scope in every tenant-owned query and cache key. Fail closed when tenant identity is missing.
- Add ADRs for material choices affecting data consistency, public API/event compatibility, security, tenancy, or operational cost.

## Documentation map
- `PROJECT_SPEC.md` — product and technical specification.
- `docs/adr/` — architecture decision records.
- `docs/architecture/` — architecture diagrams and service contracts.
- `docs/runbooks/` — operational and failure runbooks.
- `.claude/rules/` — path-specific engineering standards.
- `.claude/skills/` — on-demand procedures.

## Completion criteria
A task is complete only when its acceptance criteria are met, relevant tests pass (or failures are clearly stated), the diff is reviewed, docs/contracts are updated where necessary, and no forbidden cloud/paid dependency was introduced.
