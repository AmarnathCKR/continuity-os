# ContinuityOS Engineering Governance Pack

This pack gives Claude Code a compact, layered instruction system and establishes GitHub repository governance for ContinuityOS.

## Design principles

1. **Short always-on context.** The root `CLAUDE.md` is intentionally concise. Detailed standards are path-scoped rules; repeatable procedures are on-demand skills; non-negotiable safety checks are hooks and permission rules.
2. **Evidence over claims.** Claude must run focused checks and report the exact commands/results. It must not claim tests, benchmarks, or security checks passed unless they actually ran.
3. **Small, reviewable changes.** One issue/slice per branch and pull request. Avoid giant generated patches and broad drive-by refactors.
4. **Zero-spend by default.** No Azure/AWS/GCP provisioning, no paid AI endpoints, no cloud deployment, no remote registries, and no subscription-based services. Local development only. The hook is a defense-in-depth guard, not a substitute for operating-system/network controls or careful human review.
5. **GitHub-first governance.** `main` is the only permanent development branch initially. All changes flow through pull requests. No direct pushes to `main`.

## Install into the repository

Copy the contents of this pack into the root of the ContinuityOS repository. Merge folders carefully if they already exist; do not overwrite existing project files without reviewing the diff.

```bash
# From the ContinuityOS repository root, after extracting this pack elsewhere:
cp -R /path/to/continuityos-engineering-pack/. .
```

On Windows, use File Explorer or PowerShell `Copy-Item` to copy the files. Then inspect the resulting changes:

```bash
git status --short
git diff -- .
node --version
claude --version
```

The project should already contain the full product specification as `PROJECT_SPEC.md`. If it currently has another filename, either rename/copy that document to `PROJECT_SPEC.md` or update the reference in `CLAUDE.md` and the planning skill.

## First Claude Code session

1. Install/update Claude Code from Anthropic's official documentation.
2. Open a terminal at the repository root and run `claude`.
3. Run `/doctor` and resolve configuration problems.
4. Run `/context` to inspect what loaded. The root `CLAUDE.md` should be small; path rules should load only when relevant files are touched; full skill instructions should load only when invoked.
5. Run `/plan-work` with the request: `Read PROJECT_SPEC.md selectively and create the implementation roadmap, architecture decision register, issue backlog, dependency graph, and phase exit criteria. Do not write application code.`
6. Review the plan yourself. Do not allow an agent to turn a roadmap into a massive one-shot implementation.

Useful skills:

- `/plan-work` — convert a requirement into a bounded implementation plan.
- `/implement-issue` — implement one approved issue in a focused branch.
- `/review-change` — perform a read-only engineering review.
- `/prepare-pr` — prepare a pull request body and local evidence.
- `/write-adr` — record a durable architecture decision.
- `/release-check` — prepare a release checklist; it does not deploy or publish anything.

## Claude instruction architecture

| Mechanism | Use it for | Context / enforcement |
|---|---|---|
| `CLAUDE.md` | Project map, essential invariants, commands, workflow | Always loaded; keep concise |
| `.claude/rules/*.md` | Language/service/file-specific coding standards | Loaded only for matching paths |
| `.claude/skills/*/SKILL.md` | Planning, implementation, review, PR and release procedures | Full body loaded on invocation |
| `.claude/agents/*.md` | Read-only specialist reviews | Separate context when delegated |
| `.claude/settings.json` | Permission policy and hooks | Project-shared configuration |
| `.claude/hooks/*` | Deterministic command guardrails | Executes at tool boundary; may block |

Do not import every reference file into root `CLAUDE.md`: imports are organizational, not a token-saving mechanism. Prefer path-scoped rules and manually invoked skills.

## GitHub repository recommendation

Create a **public repository in a free GitHub organization** if public source code is acceptable. This makes the project easy to showcase and enables public-repository rulesets/protected branches. Standard GitHub-hosted runners are free for public repositories, but do not select larger runners or paid third-party services. Never put secrets, customer data, personal documents, real infrastructure state, or credentials in a public repository.

Suggested names:

- Organization: `continuity-os` (availability must be checked on GitHub)
- Repository: `continuity-os`
- Default branch: `main`
- Project identifier in issues/branches: `CONT`

If you need the repository private, check GitHub plan availability for the exact branch-protection/ruleset features before choosing. Free organization private repositories have a more limited feature set than public repositories.

## Recommended Git model

Use a lightweight trunk-based / GitHub Flow model:

```text
main  ──●────●────────●─────────●──── (protected, always green)
        \    /        \         /
         feat/...      fix/...
```

- `main`: only permanent branch; must remain buildable and testable.
- `feat/CONT-123-short-description`: new capability.
- `fix/CONT-123-short-description`: defect.
- `refactor/...`, `test/...`, `docs/...`, `chore/...`, `security/...`: other scoped work.
- `hotfix/...`: urgent production correction, still through a PR to `main`.
- `release/x.y`: create only when there is a real need to maintain an independent release line.
- `develop`/`dev`: **do not create initially**. Add one only if a real integration/staging environment and release process justify it. A branch named `dev` is not itself a staging environment.

A feature branch should normally live hours to a few days, not weeks. Use feature flags for incomplete work that needs to merge safely. Each PR should be one coherent change; split large work into independently reviewable PRs.

## Day-to-day Git commands

```bash
# Start from the latest protected main branch
git switch main
git pull --ff-only origin main

# Create a short-lived branch
git switch -c feat/CONT-123-business-contract-evaluator

# Inspect before staging
git status --short
git diff --check
git diff

# Stage explicit files and commit
git add path/to/file-a path/to/file-b
git commit -m "feat(contracts): add invariant evaluator"

# Push your feature branch only (Claude asks for confirmation before push)
git push -u origin feat/CONT-123-business-contract-evaluator

# Open a PR targeting main
gh pr create --base main --fill
```

Do not push directly to `main`. Do not force-push shared branches. Avoid `git reset --hard`, `git clean -fd`, history rewriting, and deletion of branches unless explicitly approved and the consequences are understood.

## Pull request policy

Every code change goes through a PR, including work by the repository owner. A solo maintainer can self-review the PR but cannot provide an independent approval to their own PR; therefore, use **0 required approvals while solo**, while still requiring a PR and passing checks. When another maintainer is available, require at least one independent approval and code-owner review for sensitive paths.

Recommended initial `main` ruleset for a public repo:

- Require a pull request before merging.
- Require the `repository-hygiene` status check once the starter workflow has run and GitHub offers it as a selectable check.
- Require conversation resolution.
- Require linear history.
- Block force pushes and branch deletion.
- No bypass actors, including admins, if the chosen ruleset UI permits it.
- Require up-to-date branches only if the team can tolerate the extra CI runs; revisit after observing the workflow.
- Allow squash merge only; disable merge commits and rebase merge for a consistent main history.
- Keep required approving reviews at zero until an independent reviewer exists; then set to one.

Do not enable required status checks before the workflow has completed once and the exact check name appears in GitHub's selector. Avoid merge queues at this stage; they are useful for high-traffic repositories but unnecessary overhead for a small project.

## Zero-cost GitHub Actions policy

The CI template uses a standard GitHub-hosted Linux runner and no paid deployment services. GitHub documents standard runners as free for public repositories. Keep the repository public if relying on this. Do not use larger runners, paid self-hosted runners, paid marketplace apps, deployment environments, cloud credentials, or artifact retention that is not needed. CI is for validation only; it must not deploy.

## What is deliberately not included

- No Azure deployment workflow, Terraform apply, cloud resource creation, remote registry push, or environment credentials.
- No paid LLM endpoints or model-provider API keys.
- No auto-merge bot or automatic dependency PR merging.
- No permanent `develop` branch.
- No oversized root instruction file or large always-loaded agent memory.

## Validate the pack

```bash
node .claude/hooks/block-cloud-operations.mjs < /dev/null
python3 scripts/ci/validate_repo.py
```

The hook intentionally blocks cloud command invocations from Claude Code's Bash tool. It does not block commands run outside Claude Code, through another process, or through a different tool. Keep cloud credentials out of the environment and never run a deployment command under the zero-spend policy.
