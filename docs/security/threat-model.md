# Threat model

Skeleton. Each milestone fills in the rows it affects. "Planned" means no protection exists yet.

| Threat | Intended mitigation | Milestone | Status |
|---|---|---|---|
| Cross-tenant data access | Server-side tenant scope plus row-level security | 1 | Partial: unprivileged database role only |
| Stolen agent credential | Scoped, hashed, revocable credentials | 2 | Planned |
| Malicious or oversized events | Schema validation, size and rate limits | 2 | Planned |
| Event or action replay | Deduplication and idempotency keys | 2, 6 | Planned |
| Unsafe contract expression | Typed operators, no code evaluation | 3 | Planned |
| Evidence tampering or export | Append-only records, checksums, audit | 4 | Planned |
| Unauthorized experiment target | Environment and service allowlist | 5 | Planned |
| Unsafe recovery or spoofed approval | Typed actions, single-use human approval | 6 | Planned |
| Privilege escalation through workers | Per-worker least privilege, explicit tenant context | 2, 6 | Planned |
| SSRF through integrations | No user-supplied URLs; adapter allowlist | 6 | Planned |
| Prompt injection through evidence | Read-only AI, evidence treated as untrusted data | 7 | Planned |
| Compromised dependency or image | Lockfile, pinned image tags, audits | 0 | Partial: no image scanning |
| Secrets committed to Git | Ignore rules, pre-commit scan | 0 | Active when gitleaks is installed |
| Accidental cloud spend | Policy check, no deploy commands | 0 | Active |
