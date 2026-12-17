# GitHub Organization, Repository, Branch, and PR Governance

## 1. Organization and repository

Recommended structure:

```text
GitHub Organization: continuity-os  (check name availability)
└── continuity-os                  (public repository)
```

Use an organization rather than making the project depend forever on a personal account. A free GitHub organization supports public repositories, collaborators, and team access controls. Keep the code public only if you are comfortable publishing all source, history, issues, and documentation.

### Organization settings

- Require organization members to enable two-factor authentication.
- Restrict who can create repositories if the organization grows.
- Restrict repository deletion and transfer to owners.
- Restrict visibility changes to owners.
- Keep the owner count minimal; use teams and least privilege.
- Do not create broad personal access tokens. Prefer short-lived GitHub CLI authentication and fine-grained tokens only when genuinely required.
- Never put personal access tokens in source files, `.env.example`, logs, issues, or Claude instructions.

Suggested future teams (create when people join; do not create empty teams just for appearance): `maintainers`, `platform`, `backend`, `frontend`, `security`, `docs`.

Suggested repository roles:

- Read: observers and non-code collaborators.
- Triage: issue/PR management without code writes.
- Write: active contributors.
- Maintain: trusted maintainers who manage repository work but do not need full admin.
- Admin/Owner: very small set of people responsible for repository/org settings.

## 2. Default branch and branch model

Set `main` as the default branch. It is the integration trunk and must remain green.

### Why no `dev` branch initially?

A permanent `dev` branch is useful when it represents a real integration or pre-release environment with a clear promotion process. It is not useful merely because enterprise diagrams often show `develop`.

ContinuityOS starts local-only and is initially maintained by a very small team. Use short-lived branches and PRs directly into `main`. This reduces branch drift and merge work. Add a `develop` branch only if the project later gains a separately deployed staging environment, a release train requiring stabilization, or multiple concurrently maintained release lines. Document the exact promotion/rollback process before creating it.

### Branch naming

```text
feat/CONT-123-business-continuity-contracts
fix/CONT-124-event-deduplication
refactor/CONT-125-ingestion-boundary
test/CONT-126-recovery-replay
security/CONT-127-tenant-authorization
docs/CONT-128-architecture-overview
chore/CONT-129-dependency-update
hotfix/CONT-130-critical-data-integrity
release/0.2       # only when supporting a release line
```

Branch names should be lowercase kebab-case after the type and issue key. Avoid spaces, personal names, and vague names such as `updates` or `new-feature`.

### Branch lifecycle

1. Pull latest `origin/main` with `--ff-only`.
2. Create one short-lived branch from `main`.
3. Implement one bounded issue/slice.
4. Commit focused changes with Conventional Commit messages.
5. Push the feature branch (not main) after human authorization.
6. Open a PR to `main`.
7. Pass CI and resolve review comments.
8. Squash merge and delete the branch.

Target a branch lifetime of less than a few days. If a task is larger, split it or use a feature flag. Do not keep a feature branch open for weeks without a deliberate reason.

## 3. Main branch ruleset

Create a repository ruleset targeting `main`. For a public repository, GitHub Free for organizations supports rulesets and protected branches according to the current GitHub plan documentation.

Recommended settings:

| Setting | Initial solo project | When team grows |
|---|---|---|
| Require PR | On | On |
| Required approvals | 0 (no independent reviewer exists) | 1 or more independent approvals |
| Require CODEOWNER review | Off until real owners exist | On for sensitive paths |
| Required status checks | `repository-hygiene` initially | Every required CI job |
| Require conversation resolution | On | On |
| Require linear history | On | On |
| Allow force pushes | Off | Off |
| Allow branch deletion | Off | Off |
| Bypass list | Empty | Empty except break-glass admin process |
| Require up-to-date branch | Optional initially | Enable if CI/review capacity supports it |
| Merge method | Squash only | Squash by default; revisit only for a clear need |

Do not require one approving review when you are the only person with write access: GitHub does not let an author approve their own PR. Self-review the change and use CI until an independent maintainer exists. As soon as another qualified reviewer is available, require an approval.

Enable the required check only after the workflow has run and GitHub lists the exact job name in the ruleset selector. Current starter job name: `repository-hygiene`.

## 4. Pull request rules

Every change to `main` must arrive through a PR. This includes documentation and dependency updates.

A PR must:

- Link an issue or explain why no issue is needed.
- Have one purpose and a concise title.
- Explain what changed, why, and what is explicitly out of scope.
- Include tests and exact verification evidence.
- Describe API, event, schema, and migration impacts.
- Address tenant isolation, authorization, idempotency, and security when relevant.
- Include screenshots or short recordings for UI changes, using synthetic data.
- State risks, known limitations, and rollback strategy where applicable.
- Confirm no paid/cloud dependencies or credentials were introduced.

Aim for small, reviewable PRs. A rough target of a few hundred changed lines is a guideline, not an artificial hard limit; generated code, schema migrations, and mechanical changes may be larger but must be split or justified.

## 5. Commit and release conventions

Use Conventional Commits:

- `feat(scope): ...`
- `fix(scope): ...`
- `docs(scope): ...`
- `refactor(scope): ...`
- `test(scope): ...`
- `perf(scope): ...`
- `build(scope): ...`
- `ci(scope): ...`
- `chore(scope): ...`
- `security(scope): ...`

Use Semantic Versioning when releases start: `MAJOR.MINOR.PATCH`. Before `1.0.0`, use `0.y.z` to communicate an evolving API. Create signed/annotated release tags only after an approved release process is established. Current zero-cost policy prohibits publishing packages/images and cloud deployment, but Git tags/releases can be considered later without cloud deployment if desired.

## 6. GitHub Actions and cost

The starter CI workflow uses standard GitHub-hosted Ubuntu runners. GitHub documents standard hosted runner use as free for public repositories. This depends on keeping the repository public and using standard runners; larger runners and some additional products are chargeable. Avoid artifact uploads, paid services, deployment steps, remote registry pushes, and secrets. CI is validation-only.

Workflow hardening:

- Use `permissions: contents: read` by default.
- Pin every third-party action to a verified full 40-character commit SHA and include a version comment.
- Set `persist-credentials: false` for checkout unless authenticated Git operations are specifically required.
- Never run untrusted pull-request code in `pull_request_target` with secrets or write tokens.
- Do not expose secrets to fork-originated PRs.
- Use concurrency groups and timeouts to avoid redundant work.
- Do not allow CI to deploy or publish.

## 7. Security and quality features

For a public repo, enable the security features offered at no additional charge on the selected plan:

- Dependency graph.
- Dependabot alerts.
- Dependabot security updates.
- Secret scanning and push protection where available for the repository/plan.
- Code scanning / CodeQL where available for public repositories.

Review the current plan feature matrix before relying on any feature. Keep local secret detection in addition to GitHub scanning. GitHub alerts do not replace code review or threat modeling.

## 8. CODEOWNERS

Copy `.github/CODEOWNERS.example` to `.github/CODEOWNERS` only after creating actual GitHub accounts/teams with write access. Replace all examples; do not leave fake team names. For a solo project, a CODEOWNERS file is optional until reviewers exist.

When team members join, use CODEOWNERS for high-risk boundaries: auth/tenancy, ingestion, event schemas, persistence/migrations, recovery execution, AI tool permissions, infrastructure, and CI workflows.

## 9. When to introduce `develop`

Create a permanent `develop` branch only if all these are true:

1. There is a persistent integration/staging environment or a release-candidate process.
2. Work is intentionally accumulated and promoted from `develop` to `main`.
3. The team has clear owners for stabilization, release cut, hotfixes, and back-merges.
4. CI runs against both branches and `main` remains production/release-ready.
5. The team accepts the extra merge/rebase and branch-drift overhead.

If these conditions do not exist, keep a single protected `main` plus short-lived branches.

## 10. Suggested labels

Use a small stable label set:

- Type: `type:feature`, `type:bug`, `type:security`, `type:docs`, `type:maintenance`.
- Area: `area:frontend`, `area:backend`, `area:platform`, `area:data`, `area:ai`, `area:security`.
- Priority: `priority:P0`, `priority:P1`, `priority:P2`, `priority:P3`.
- Status: `status:needs-triage`, `status:blocked`, `status:ready`.

Do not over-label or create labels that are not used.
