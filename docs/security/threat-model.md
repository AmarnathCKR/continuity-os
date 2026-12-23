# Threat model

Skeleton. Each milestone fills in the rows it affects. "Planned" means no protection exists yet.

| Threat | Intended mitigation | Milestone | Status |
|---|---|---|---|
| Cross-tenant data access | Organization-scoped routes, explicit filters, forced row-level security, composite keys ([ADR-0004](../adr/0004-tenant-isolation-and-api-routing.md)) | 1 | Active for organizations, members and the registry. A test fails for any organization route, including those for events, without cross-tenant coverage, and `make test-e2e` checks that an outsider is refused by the pages and the API |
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
| Stolen agent credential | One environment per credential, stored as a hash, 90-day expiry, `cos_agent_` prefix for secret scanning, token never logged. Revocation waits for in-flight batches and cannot be starved; events record the credential that sent them ([ADR-0008](../adr/0008-agent-credentials-and-ingestion-security.md)) | 2 | Active. A test races ingestion against the control API's own revocation code. No quarantine for events already sent |
| Malicious or oversized events | Envelope validation; size, count, depth and number limits; no `\u0000`, lone surrogates, duplicate keys or invalid UTF-8, so the gateway and PostgreSQL read the same event; one bad event never aborts its batch ([ADR-0006](../adr/0006-event-envelope.md)) | 2 | Active. A fuzz test checks that PostgreSQL stores whatever the gateway accepts |
| Event or action replay | Unique event identity per environment and service; a reused ID with different content is rejected, not merged ([ADR-0006](../adr/0006-event-envelope.md#5-identity-duplicates-and-conflicts)); consumers record each message once | 2, 6 | Active for ingestion and the event worker. Tests kill the worker and repeat its messages |
| Unsafe contract expression | Typed operators, no code evaluation | 3 | Planned |
| Evidence tampering or export | Append-only records, checksums, audit | 4 | Planned |
| Unauthorized experiment target | Environment and service allowlist; no production environments | 1, 5 | Partial: the API and database refuse production environments; the allowlist is planned |
| Unsafe recovery or spoofed approval | Typed actions, single-use human approval | 6 | Planned |
| Privilege escalation through workers | One database role per process, each refused at startup if over-privileged or given another role's URL; no role can change an event; the relay is the only cross-tenant reader, limited to event attributes and checked by the catalog test ([ADR-0008](../adr/0008-agent-credentials-and-ingestion-security.md#5-database-roles)) | 2, 6 | Partly active: roles, grants, policies, the shared role check and the catalog test (Milestone 2, task 04). The gateway, the relay and the event worker use theirs (tasks 05, 09 and 10). The worker also checks that no grant is missing |
| Forged or altered stream messages | Messages carry no `data`; the worker sets the tenant from the message, row-level security and a composite foreign key must agree, and it records only the stored event; mismatches go to the dead-letter topic ([ADR-0007](../adr/0007-ingestion-architecture-and-delivery.md#7-worker)) | 2 | Active. Every attribute is compared with the stored event. A message that keeps failing or crashing the worker is dead-lettered, so it cannot stop other organizations' summaries. Replaying a dead letter only puts the same message on the stream again, and the same checks apply |
| Event flood from one producer or organization | Limits per address, credential, organization and gateway, counted in events and bytes, with fair sharing of the gateway's budget. Address limits apply before the database; byte limits before the body is read, event limits before anything is written ([ADR-0008](../adr/0008-agent-credentials-and-ingestion-security.md#3-limits)). Limits are per gateway instance, and no retention job exists yet | 2 | Active |
| Script injection through event data in the console | `data` and every attribute a producer chooses rendered as escaped text, never as links, under the existing content security policy. Hidden characters in `data` are shown as escapes | 2 | Active. A browser test uses a script payload and a `javascript:` URI |
| Tampering through the local broker | Kafka has no authentication locally: a local process could read event attributes, move consumer offsets, or fill the topic with batches that cost the worker memory. Only the client port is published, on loopback, and the relay and the worker refuse a broker elsewhere; events stay complete in PostgreSQL. Shared environments need TLS, authentication and ACLs | 2 | Accepted for local development |
| SSRF through integrations | No user-supplied URLs; adapter allowlist | 6 | Planned |
| Prompt injection through evidence | Read-only AI, evidence treated as untrusted data | 7 | Planned |
| Compromised dependency or image | Lockfile, pinned image tags, audits | 0 | Partial: no image scanning |
| Secrets committed to Git | Ignore rules, pre-commit scan | 0 | Active when gitleaks is installed |
| Accidental cloud spend | Policy check, no deploy commands | 0 | Active |
