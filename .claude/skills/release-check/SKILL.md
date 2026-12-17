---
name: release-check
description: Verify release readiness and prepare notes; never deploy or publish automatically.
disable-model-invocation: true
---
# Release readiness check

1. Inspect current branch, `main`, tags, changelog, open release blockers, and CI status.
2. Verify versioning and Conventional Commit / SemVer implications.
3. Check tests, typechecks, build, dependency/security alerts, migrations, API/event compatibility, feature flags, observability, and runbooks.
4. Check `SECURITY.md`, license, release notes, and upgrade/migration guidance.
5. Produce a go/no-go checklist with evidence and unresolved risks.
6. Do not create tags, GitHub releases, publish packages/images, run migrations against shared systems, or deploy. Those actions are prohibited by the zero-spend policy unless the user later explicitly changes it.
