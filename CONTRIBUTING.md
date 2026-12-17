# Contributing to ContinuityOS

## Before starting

- Read `README.md`, relevant sections of `PROJECT_SPEC.md`, and the applicable ADRs.
- Search existing code and open issues before proposing a new abstraction or dependency.
- Create or reference a GitHub issue for non-trivial work.
- Confirm the work is compatible with the zero-spend policy: local-only infrastructure, local AI, no paid APIs, no cloud deployments.

## Branch and pull request workflow

1. Start from the latest `main` and create a short-lived branch: `feat/CONT-123-description`, `fix/CONT-123-description`, `docs/...`, `test/...`, `refactor/...`, `chore/...`, or `security/...`.
2. Make one coherent change. Prefer small pull requests that can be reviewed quickly.
3. Add regression tests and update docs/contracts when behavior changes.
4. Run targeted tests, then relevant typecheck/lint/build checks. Include exact commands and results in the PR.
5. Inspect `git diff --check`, the full diff, generated files, and secret exposure before pushing.
6. Open a PR targeting `main`; fill every relevant section in the PR template.
7. Resolve all review conversations and wait for required checks/reviews.
8. Squash merge. Delete the short-lived branch.

Do not push directly to `main`, force-push shared branches, or merge without required checks. Do not make releases or deployments under the current zero-spend policy.

## Commit messages

Use Conventional Commits:

```text
<type>(<scope>): <imperative summary>

[optional body]

[optional footer]
```

Examples:

```text
feat(contracts): add invariant evaluation
fix(ingestion): deduplicate retried events
test(recovery): cover compensation timeout
docs(architecture): record tenant isolation model
security(auth): reject cross-tenant resource access
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`, `security`.

Use `BREAKING CHANGE: ...` in the footer for incompatible changes. Follow Semantic Versioning when publishing releases.

## Engineering expectations

- Validate all external input.
- Enforce tenant scope in backend authorization and data access.
- Make event consumers idempotent and observable.
- Bound concurrency, buffers, retries, payload sizes, and execution time.
- Preserve backward compatibility for APIs, events, and persisted data unless an approved migration strategy exists.
- Do not log secrets or sensitive data.
- Add an ADR for material cross-service, data, security, or operational decisions.

## Project rules

- `indeterminate` is never treated as `pass`.
- Contracts and recovery plans never execute arbitrary code.
- The full definition of done is section 26 of [`PROJECT_SPEC.md`](PROJECT_SPEC.md).

## Tests and evidence

Run `make check` before every push. Run `make security` before opening a pull request.

A PR must state what was tested, with commands and observed outcomes. If a check could not run, state why. Never replace a failing test with a weaker assertion just to get a green check.
