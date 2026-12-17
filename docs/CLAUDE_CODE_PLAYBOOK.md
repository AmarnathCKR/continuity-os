# Claude Code Playbook for ContinuityOS

## 1. Use the smallest amount of context that solves the task

- Start each unrelated task with `/clear` rather than carrying a long conversation forward.
- Use `/context` to inspect loaded instructions and MCP/tool context.
- Ask Claude to inspect only named directories/files relevant to the issue. Avoid broad `cat` commands for huge files.
- Keep root `CLAUDE.md` under 200 lines; target fewer than 100 lines where practical.
- Use path-scoped rules for language/service standards. Do not `@import` every standard into the root file; imports still load and cost context.
- Use on-demand skills for procedures. For manual-only skills, `disable-model-invocation: true` prevents Claude from auto-invoking them and keeps the full procedure out of context until called.
- Use subagents for independent read-only review/research tasks where a concise summary is more useful than importing all investigation output into the main context.
- Keep subagent count modest. Parallel agents are not automatically cheaper; every agent has its own context and model usage.

## 2. Efficient task prompts

A good task request includes:

```text
Issue: CONT-123
Goal: <one observable outcome>
Scope: <allowed services/files>
Non-goals: <what not to change>
Acceptance criteria: <testable bullets>
Constraints: local-only, no paid services, preserve tenant isolation
Please inspect first, plan briefly, implement only this issue, run focused checks, and report exact evidence.
```

Avoid prompts like "build the entire platform" for implementation. Use the planning skill to break the platform into issues, then implement one vertical slice at a time.

## 3. Avoid noisy tool output

- Prefer `git diff --stat`, `git diff -- path`, focused test names, and tail/head-limited logs.
- Use `--quiet`, JSON summaries, or filtered output when tools support them.
- Do not paste dependency trees, huge generated files, full logs, or complete lockfiles into the conversation unless necessary.
- Ask for summary plus file/line references; retrieve only a specific section when a detail needs verification.
- Run the fastest relevant test first. Do not run the entire suite after every tiny edit unless the change is cross-cutting.

## 4. Subagents

Use read-only agents for clearly separable tasks:

- `code-reviewer`: correctness, tests, compatibility, maintainability.
- `security-reviewer`: tenancy, authorization, data exposure, AI tool boundary.

Do not spawn an agent for every small edit. Never let two agents edit the same files concurrently. If a task requires parallel implementation, partition by independent service/package boundaries and integrate with explicit contracts.

## 5. Memory and durable knowledge

- Durable decisions go into ADRs, specs, runbooks, or tests—not only chat memory.
- Correct a repeated mistake by updating the smallest relevant rule or hook.
- Do not add speculative rules. Add a new instruction only after a real requirement, recurring failure, or explicit owner decision.
- Review rule files periodically for stale instructions, duplication, contradictions, and unused paths.

## 6. Model and cost discipline

- Choose the lowest-cost model/effort level that can handle the task correctly; use stronger reasoning for architecture, security, data migrations, and difficult distributed-systems bugs.
- Do not change model settings mid-task without a reason.
- Do not send source code, logs, or incident data to remote third-party tools/models without explicit approval.
- Local AI uses Ollama on loopback only. If unavailable, show a clear unavailable state rather than silently falling back to a hosted provider.

## 7. Verification discipline

Claude is a probabilistic assistant. Text instructions are not enforcement. Critical requirements must also be checked by code, CI, permission rules, and review. The local cloud-operation hook and CI hygiene script are guardrails, not proof against all bypasses.
