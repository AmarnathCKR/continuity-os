---
name: prepare-pr
description: Prepare a focused pull request description and pre-merge evidence without pushing or creating the PR.
disable-model-invocation: true
---
# Prepare a pull request

1. Inspect current branch, issue reference, `git status`, commit list, and complete diff against the base branch.
2. Confirm the branch is not `main` and the target is `main` unless a documented release branch applies.
3. Run `git diff --check` and relevant local tests. Identify any checks not run and why.
4. Review for secrets, generated files, unrelated changes, breaking API/event/data changes, tenant isolation, and cloud/paid dependencies.
5. Produce a PR title using Conventional Commit style and a completed `.github/PULL_REQUEST_TEMPLATE.md` body.
6. Include linked issue (`Closes #...`), summary, motivation, implementation, tests/evidence, risks, migrations/rollback, API/event changes, screenshots if UI changed, and checklist.
7. Do not push, create the PR, request reviewers, or merge. Provide suggested commands and wait for explicit authorization.
