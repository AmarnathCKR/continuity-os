# Threat model

Skeleton. Each milestone fills in the rows it affects. "Planned" means no protection exists yet.

| Threat | Intended mitigation | Milestone | Status |
|---|---|---|---|
| Cross-tenant data access | Organization-scoped routes, explicit filters, forced row-level security, composite keys ([ADR-0004](../adr/0004-tenant-isolation-and-api-routing.md)) | 1 | Active for organizations, members and the registry. A test fails for any organization route without cross-tenant coverage, and `make test-e2e` checks that an outsider is refused by the pages and the API |
| Access used after revocation | Membership re-read under lock in the same transaction as each write | 1 | Active |
| Refused access goes unnoticed | Log with user, requested organization and reason | 1 | Active; no alerting |
| Privilege escalation through member roles | Only owners manage owners; at least one active owner | 1 | Active, including under concurrent changes |
| Stolen or guessed invitation link | 256-bit token stored as a hash, 72-hour expiry, single use, verified email match | 1 | Active. The console puts the token in the URL fragment, removes it from the address at once, and keeps it only in memory or, during sign-in, encrypted on its server |
| Invitation claimed by changing one's email | Keycloak marks a changed email unverified; only verified emails are stored | 1 | Active and tested against Keycloak |
| One organization exhausts shared capacity | Registered services limited per organization, counted under the organization lock | 1 | Active for services; other limits arrive with their features |
| Misused database credentials | Separate bootstrap, migration and runtime roles; API startup check | 1 | Active |
| Token theft from the browser | Tokens kept on the console server, encrypted in Redis ([ADR-0005](../adr/0005-authentication-and-browser-sessions.md)); content security policy with a nonce | 1 | Active. A browser test finds no token in storage, page source, bundles or URLs. Injected scripts could still send requests as the user |
| Session fixation or theft | New session ID at sign-in; `Secure`, `HttpOnly`, `SameSite=Strict` cookie; idle and absolute limits | 1 | Active. Local traffic is plain HTTP, so a shared environment needs HTTPS |
| Cross-site request forgery | Exact `Origin` check plus session-bound CSRF token | 1 | Active, including from another `localhost` port |
| Forged or misused access token | Signature, algorithm, issuer, audience, authorized party and expiry checks | 1 | Active. A stolen token still works until it expires, at most 5 minutes |
| Account takeover through a reused email | Users matched by issuer and subject, never by email | 1 | Active |
| Public sign-in client misused | Confidential client, PKCE S256, single-use refresh tokens | 1 | Active in the local realm |
| Stolen agent credential | Scoped, hashed, revocable credentials | 2 | Planned |
| Malicious or oversized events | Schema validation, size and rate limits | 2 | Planned |
| Event or action replay | Deduplication and idempotency keys | 2, 6 | Planned |
| Unsafe contract expression | Typed operators, no code evaluation | 3 | Planned |
| Evidence tampering or export | Append-only records, checksums, audit | 4 | Planned |
| Unauthorized experiment target | Environment and service allowlist; no production environments | 1, 5 | Partial: the API and database refuse production environments; the allowlist is planned |
| Unsafe recovery or spoofed approval | Typed actions, single-use human approval | 6 | Planned |
| Privilege escalation through workers | Per-worker least privilege, explicit tenant context | 2, 6 | Planned |
| SSRF through integrations | No user-supplied URLs; adapter allowlist | 6 | Planned |
| Prompt injection through evidence | Read-only AI, evidence treated as untrusted data | 7 | Planned |
| Compromised dependency or image | Lockfile, pinned image tags, audits | 0 | Partial: no image scanning |
| Secrets committed to Git | Ignore rules, pre-commit scan | 0 | Active when gitleaks is installed |
| Accidental cloud spend | Policy check, no deploy commands | 0 | Active |
