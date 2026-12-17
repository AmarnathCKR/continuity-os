---
name: review-change
description: Perform a read-only engineering review of the current branch or diff.
disable-model-invocation: true
---
# Review a change

Review the diff against its issue/spec acceptance criteria. Do not modify files unless separately asked.

Prioritize findings in this order:
1. Security, authorization, tenant-isolation, secrets, unsafe AI/tool execution.
2. Data integrity, duplicate effects, transaction boundaries, schema/event compatibility, migrations.
3. Correctness, race conditions, retry/idempotency, timeouts, resource leaks, unbounded work.
4. API compatibility, error semantics, observability, operational recovery.
5. Tests and docs: missing regression coverage, misleading instructions, unverified claims.

For each finding include severity (`P0`–`P3`), file/line, concrete failure scenario, impact, and a minimal remediation. Do not report stylistic preferences as blockers. If no findings are found, say so and list review scope/limitations. Do not infer that tests passed unless test output is available.
