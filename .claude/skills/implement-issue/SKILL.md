---
name: implement-issue
description: Implement one approved ContinuityOS issue in a focused branch with tests and evidence.
disable-model-invocation: true
---
# Implement one issue

1. Confirm the current branch is not `main`; inspect `git status --short`. Never discard or overwrite pre-existing user changes.
2. Read the issue acceptance criteria and only the relevant spec, rules, ADRs, source files, and tests.
3. If no branch exists, create one using `feat/CONT-123-short-description`, `fix/...`, `docs/...`, `test/...`, `refactor/...`, `chore/...`, or `security/...`. Do not push without explicit approval.
4. Write a short implementation checklist before editing. Keep the work limited to the issue.
5. Search for existing code and follow established patterns. Avoid unnecessary dependencies and broad refactors.
6. Implement the smallest coherent vertical slice. Add tests before or alongside behavior changes.
7. Run targeted tests first. Then run relevant typecheck, lint, integration tests, and build only if available and relevant.
8. Inspect the full diff and `git diff --check`. Review security, tenant isolation, migration compatibility, logs, error handling, and operational limits.
9. Update API/event docs, ADRs, runbooks, and changelog only when the behavior or decision requires it.
10. Stop before remote push, PR creation, merge, release, deployment, or destructive Git operations unless the user explicitly authorizes that exact action.
11. Report files changed, tests run/results, unresolved risks, and exact next Git command. Do not claim unrun checks passed.
