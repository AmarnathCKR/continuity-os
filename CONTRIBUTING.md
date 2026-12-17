# Contributing

1. Branch from `main`: `feat/<topic>`, `fix/<topic>` or `docs/<topic>`.
2. Use [Conventional Commits](https://www.conventionalcommits.org/), for example
   `feat(contracts): validate invariant thresholds`.
3. Run `make check` before pushing. Run `make security` before a release.
4. Keep pull requests focused, and add tests for behavior changes.

## Rules that reviews enforce

- No paid service, cloud dependency or committed secret.
- Tenant scope and permissions are enforced on the server, with a negative test.
- Operations that can be retried are idempotent.
- `indeterminate` is never treated as `pass`.
- Contracts and recovery plans never execute arbitrary code.

The full definition of done is section 26 of the
[specification](docs/product/continuityos-project-spec.md).

## Architecture decisions

Copy [`docs/adr/template.md`](docs/adr/template.md) to the next number when a change adds a
technology, splits out a service, or changes a guarantee. Accepted ADRs are not rewritten; a new
one supersedes them.
