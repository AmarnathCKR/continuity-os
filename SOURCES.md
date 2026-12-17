# Research sources and rationale

Research checked on **17 December 2026**. Product docs and platform plan pages can change; re-check before relying on feature availability or pricing.

## Claude Code — official documentation

- [Claude Code best practices](https://code.claude.com/docs/en/best-practices) — keep `CLAUDE.md` short, scope rules to paths, use skills for procedures, and enforce non-negotiable behavior with hooks/permissions rather than relying on prose.
- [How Claude remembers your project](https://code.claude.com/docs/en/memory) — root memory, path-scoped rules, imports, loading behavior, and the recommendation to target under 200 lines per `CLAUDE.md`. Imports organize content but do not reduce its context cost.
- [Skills](https://code.claude.com/docs/en/skills) — full skill instructions load on invocation; `disable-model-invocation: true` is appropriate for explicit side-effecting workflows such as deploy/commit/release.
- [Hooks reference](https://code.claude.com/docs/en/hooks) — deterministic tool-boundary hooks, matchers, input/output, and exit code 2 to block a tool call.
- [Permissions](https://code.claude.com/docs/en/permissions) — allow/ask/deny rules for tools and Bash commands.
- [Subagents](https://code.claude.com/docs/en/sub-agents) — isolated contexts and restricted tool access; useful for independent research/review, not a reason to spawn agents for every small task.
- [Settings](https://code.claude.com/docs/en/settings) — project-shared and user-local settings, precedence, and settings behavior.
- [Anthropic Claude Code best practices article](https://www.anthropic.com/research/claude-code-best-practices) — earlier guidance; Anthropic notes the current best-practices documentation has moved to the docs site.
- [Claude Code: steering with skills, hooks, rules, and subagents](https://claude.com/resources/articles/steering-claude-code-skills-hooks-rules-subagents-and-more) — describes context loading differences and when to use each mechanism.
- [Maximizing the value of Claude Code sessions](https://claude.com/resources/articles/maximizing-the-value-of-your-claude-code-sessions) — focused sessions, context inspection, compact outputs, and batching.

## Research papers

- Liu et al., [Lost in the Middle: How Language Models Use Long Contexts](https://aclanthology.org/2024.tacl-1.9/), Transactions of the Association for Computational Linguistics 12 (2024), 157–173. The study finds that tested models can degrade when relevant information appears in the middle of long contexts. It supports minimizing irrelevant always-loaded instructions, but it does **not** prove that a specific `CLAUDE.md` length guarantees better coding outcomes.
- [Found in the Middle: How Language Models Use Long Contexts Better via Plug-and-Play Positional Encoding](https://proceedings.neurips.cc/paper_files/paper/2024/file/6ffdbbe354893979367f93e2121e37dd-Paper-Conference.pdf) (NeurIPS 2024). Relevant context-use research; not a direct study of Claude Code configuration.

## Software delivery / Git research and guidance

- [DORA: Trunk-based development](https://dora.dev/capabilities/trunk-based-development/) — encourages small batches, frequent integration, and few active branches; identifies slow/heavy review and poor test automation as adoption pitfalls.
- [DORA: Working in small batches](https://dora.dev/capabilities/working-in-small-batches/) — recommends small, independently reviewable changes and warns that large AI-generated PRs create review burden.
- [GitHub Flow](https://docs.github.com/en/get-started/using-github/github-flow) — short-lived topic branch, commits, PR review, merge to default branch.
- [GitHub protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) and [rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets) — require PRs/checks/reviews and restrict force pushes/deletion.
- [GitHub CODEOWNERS](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) — ownership-based review requests; code owners must have write access.
- [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use) — least privilege and immutable action pinning (full commit SHA).
- [GitHub Actions billing and usage](https://docs.github.com/en/actions/concepts/billing-and-usage) — standard runner usage is free for public repositories; private repo and larger runner conditions differ.
- [GitHub rulesets availability](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets) and [GitHub plans](https://docs.github.com/en/get-started/learning-about-github/githubs-plans) — check current plan availability for public/private features.

## Community / forum observations (anecdotal, not authoritative)

These discussions are useful as practitioner signals, not controlled evidence:

- [Reddit: CLAUDE.md, rules, hooks, agents, skills](https://www.reddit.com/r/ClaudeCode/comments/1pxou18/claudemd_rules_hooks_agents_commands_skills/) — practitioners discuss moving away from one giant instruction file toward separate rules, skills, hooks, and agents.
- [Reddit: mapping the `.claude/` folder](https://www.reddit.com/r/ClaudeAI/comments/1vq4zp4/i_kept_rereading_the_docs_every_time_i_set_up_a/) — users discuss path-scoped rules, hooks in settings, and the fact that imports do not save context.
- [Reddit: Claude Code setup after months of use](https://www.reddit.com/r/claude/comments/1spef7j/my_full_claude_code_setup_after_months_of_daily/) — practitioner account emphasizing context discipline and limited persistent instructions; claims are individual experience, not verified causal findings.
- [Reddit: right rules but Claude still breaks them](https://www.reddit.com/r/ClaudeCode/comments/1yhr8hf/my_claudemd_has_the_right_rules_claude_code_still/) — recent example of why important constraints should be enforced with deterministic controls and reviewed tool permissions, not only prose.
- [Reddit: GitFlow vs trunk-based experience](https://www.reddit.com/r/ExperiencedDevs/comments/1op32p2) — discusses release trains, staging branches, and when a `develop` branch may be useful. Opinions vary; choose based on actual deployment/release topology.

## How to interpret the research

1. Official docs define supported Claude Code features and GitHub capabilities; use them for syntax and plan eligibility.
2. Research papers explain general context limitations, not a magic token threshold or guaranteed agent performance.
3. DORA offers evidence-informed software delivery guidance; trunk-based development still requires fast, meaningful tests and small reviews.
4. Reddit/forum posts reveal practical failure modes and workflow preferences, but are self-reported and should not override product documentation or security requirements.
5. This pack is intentionally conservative: a small root file, scoped rules, explicit skills, read-only agents, and a narrowly-scoped cloud operation hook.
