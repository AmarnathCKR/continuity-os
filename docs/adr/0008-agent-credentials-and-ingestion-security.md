# ADR-0008: Agent credentials and ingestion security

- Status: Accepted
- Date: 2026-12-21
- Decision owners: Repository owner
- Related issue/PR: Milestone 2, [task 01](../planning/milestone-2-event-ingestion.md)
- Amends [ADR-0004](0004-tenant-isolation-and-api-routing.md):
  - section 1: more database roles;
  - section 2: one more pre-tenant policy;
  - section 3: one more lock;
  - section 4: permissions, where viewers lose parity;
  - section 7: routes.

## Context

Applications send events without a signed-in user. Section 11.1 of the specification requires a
dedicated agent credential with environment-scoped permissions, and forbids reusing user tokens.
Section 12.1 stores only a hash of each credential. IAM-006 asks for revocable credentials.

The rules in ADR-0004 still apply: tenant identity comes from the authenticated principal, row-level
security is forced, and revocation takes effect at the next write. Milestone 2 adds three database roles
with different needs, one of which must read across tenants
([ADR-0007](0007-ingestion-architecture-and-delivery.md)).

PostgreSQL 18.7 was tested on 2026-12-21, with a non-owner ingest role and forced row-level security:

| Scenario | Result |
|---|---|
| Ingest role, `SELECT` only, locks its credential `FOR SHARE` | **Permission denied.** Every row lock needs `UPDATE` on a column, and an `UPDATE` policy |
| Ingest role reads by hash, no tenant set | Sees exactly the one credential |
| Ingest role reads by hash with a tenant set | Sees nothing, so it can never list a tenant's credentials |
| Transaction-level advisory locks: a batch holds a shared lock for 3 s; a revocation asks for the exclusive lock; a second batch then asks for the shared lock | The revocation waits for the first batch. The second batch **waits behind the revocation** and then reads the credential as revoked. A stream of batches cannot starve a revocation. No table permission is needed |

## Decision drivers

- A leaked credential reaches one environment of one organization, and can be stopped at once.
- The credential's secret never appears in the database, logs, audit records or a second response.
- Event scope comes from the credential, never from the event.
- Each process has only the database access it needs, and the one cross-tenant exception is narrow.
- No request can make the gateway or the shared database do unbounded work.
- Failures deny access.

## Considered options

### Credential type

- **Random opaque token, stored as a hash (chosen).** Same pattern as invitations: easy to revoke, nothing
  to verify offline, and a fast hash is enough because the token is random.
- **Keycloak client credentials (OAuth).** Standard, but every producer would need a Keycloak client, and
  revocation would wait for token expiry.
- **Signed JWT issued by the control API.** Verified without a database read, but revocation needs a deny
  list, which is the database read again.

### Making revocation immediate

- **Transaction-level advisory locks keyed by credential (chosen).** Batches take a shared lock and a
  revocation takes an exclusive one. This needs no table permission, and the lock queue is fair, as tested
  above.
- **Row lock on the credential.** Needs an update grant and an update policy for the ingest role, which
  would then be one mistake away from un-revoking credentials.

### Event scope

- **Derived from the credential; scope fields in an event must match (chosen).**
- **Taken from the event and checked against the credential.** Same security, but producers must repeat
  IDs they cannot change, and a missing field becomes an error.

### Limits

- **In-memory token buckets in each gateway instance (chosen for Milestone 2).** No dependency on Redis,
  and exact for the single local instance.
- **Shared counters in Redis.** Correct across instances, but ingestion would stop when Redis does.
  Revisit when a second gateway instance exists (Milestone 8).

## Decision

### 1. Credentials

| Property | Rule |
|---|---|
| Format | `cos_agent_` followed by 32 random bytes as 43 base64url characters without padding. The prefix lets secret scanners find leaked tokens |
| Storage | SHA-256 hash only, unique. The token is in the create response once |
| Scope | One environment (required), optionally one service. A service must be linked to that environment; a composite foreign key to `service_environments` enforces it |
| Permission | `events:write` only |
| Expiry | `AGENT_CREDENTIAL_TTL_DAYS` (90), set by the server |
| Name | Required plain-text label, up to 100 characters |
| Limit | 20 active (unrevoked and unexpired) credentials per environment, counted while holding the organization lock, as the service limit is |
| Revocation | Sets `revoked_at` immediately and cannot be undone. Expired credentials can be revoked. Revoking one that is already revoked changes nothing and returns it, as with invitations |

- **Idempotency:** creating a credential needs `Idempotency-Key`. A replay returns the credential without
  its token, as invitations do
  ([ADR-0004, section 8](0004-tenant-isolation-and-api-routing.md#8-idempotency)).
- **Creation locks:** in the ADR-0004 order, creation locks:
  1. the organization;
  2. the caller's membership;
  3. the project and system, `FOR SHARE`.

  An archived project or system returns 409.
- **Audit:** creation and revocation write audit records with the credential, environment and service
  IDs. They never contain the token or its hash.
- **Responses:** they list their columns explicitly. `token_hash` never appears in any response,
  idempotency record or audit record.
- **Archived scope:** a credential stops working while its project or system is archived. An event
  accepted while an archive commits is acceptable, so ingestion takes no lock on either.

### 2. Authenticating a request

1. **Format:** read the `Authorization: Bearer` value. It must be exactly `cos_agent_` plus 43 base64url
   characters. Otherwise return 401 without any lookup; this counts as a failed authentication. A
   Keycloak access token is never accepted.
2. **Lookup without a lock:** in a short read, set `app.agent_token_hash` and find the credential.
   - The hash is always passed as a bound parameter, so it never appears in query text or
     `pg_stat_activity`. Bootstrap sets `log_parameter_max_length` and
     `log_parameter_max_length_on_error` to 0 for the ingest role, so statement logs omit it too.
   - The policy `by_agent_token_hash` lets `continuityos_ingest` see only the row with that hash, and only
     while no tenant is set.
   - Unknown, revoked and expired credentials return 401 and count as failed authentication.
3. **Limits and validation:** apply limits (section 3), then validate the events (ADR-0006). No
   transaction is open.
4. **Write transaction:**
   - take `pg_advisory_xact_lock_shared(2, continuityos.agent_credential_lock_key(id))`;
   - read the credential again by hash; revoked or expired returns 401;
   - set `app.tenant_id` from the credential;
   - check that the environment, system and project are active (403 `SCOPE_INACTIVE` if not), and check
     the events' services;
   - insert, then commit.

- **Revocation in the control API:** after the caller's membership, take `pg_advisory_xact_lock` on the
  same key, then set `revoked_at`.
  - A revocation waits for batches already writing, and later batches wait for it. Once it commits, no
    event is accepted with that credential.
  - If the revocation times out waiting, it returns an error, never success.
- **Lock order:** this is a new item 3a in
  [ADR-0004's lock order](0004-tenant-isolation-and-api-routing.md#3-authorized-transaction), after the
  target membership or invitation.
- **Lock key:** `continuityos.agent_credential_lock_key(uuid)` is a SQL function created by the
  migration. Both services call it, so Go and TypeScript can never lock different keys.
  - It returns the last 32 bits of the ID, which are random in UUIDv7. The first bits are a timestamp, so
    credentials created close together would collide.
  - Two credentials that share a key only wait for each other.
  - Advisory locks always use the two-integer form, with the class first: 1 is the relay's leadership,
    2 is a credential.
- **Logging:** the specific reason for a 401 is logged with the credential ID when one is known, never
  with the token.

### 3. Limits

| Limit | Key | Default |
|---|---|---|
| Requests per minute | Socket address | 600 (`INGEST_REQUESTS_PER_ADDRESS_PER_MINUTE`) |
| Failed authentications per minute | Socket address | 60 (`INGEST_FAILED_AUTH_PER_ADDRESS_PER_MINUTE`). Tokens that matched an active credential in the last minute are exempt |
| Events per minute | Credential | 600 (`INGEST_RATE_LIMIT_PER_MINUTE`) |
| Bytes per minute | Credential | 16 MiB (`INGEST_BYTES_PER_MINUTE`) |
| Events per minute | Organization | 1,800 (`TENANT_INGEST_RATE_PER_MINUTE`, raised from 600 so one credential cannot use an organization's whole allowance) |
| Bytes per minute | Organization | 32 MiB (`TENANT_INGEST_BYTES_PER_MINUTE`) |
| Bytes per minute | Whole gateway | 64 MiB (`INGEST_GLOBAL_BYTES_PER_MINUTE`), with fair sharing below |
| Concurrent requests | Whole gateway | 64 (`INGEST_MAX_CONCURRENT_REQUESTS`); more get 503 |

- **What counts:** every submitted event and every body byte counts, whether accepted, duplicate or
  rejected.
- **Buckets:** each is a token bucket whose capacity equals its per-minute value, refilled continuously.
- **Refusal:** a request that would exceed any limit is refused whole with 429 and `Retry-After`. It is
  never partly accepted.
- **Keys:** only socket addresses and verified credential and organization IDs are used, so unknown tokens
  cannot create or evict credential buckets.
- **Bounded memory:** each limiter tracks at most 10,000 keys. Only buckets that have refilled completely
  are evicted, which never grants extra capacity. If none can be, a new key is refused with 429.
- **Fair share:** when the gateway-wide bucket is more than 75% used, an organization is refused first if
  it sent more than the gateway limit divided by the number of organizations active in the last minute.
  So a few organizations cannot use up the gateway for everyone.
- **HTTP server limits:** 16 KiB of headers, a 5-second header read timeout, the request timeout and the
  body limit.
- **Instances:** limits apply per gateway instance. This is documented.

### 4. Permissions

Added to the [ADR-0004 matrix](0004-tenant-isolation-and-api-routing.md#4-permissions):

| Permission | owner | admin | operator | engineer | viewer | auditor |
|---|---|---|---|---|---|---|
| `credentials:manage` | yes | yes | | | | |
| `events:read` | yes | yes | yes | yes | | |

- `credentials:manage` covers listing, creating and revoking credentials.
- **Viewers:** they lose read parity with operators and engineers. The specification limits viewers to
  dashboards and incidents, and event data is application data.
- **Console notice:** it changes, in the task that adds `events:read`, to say that operator and engineer
  are identical.

### 5. Database roles

**Startup checks:**
- Each role is refused at startup if it is a superuser, has `BYPASSRLS`, owns a table or is a member of
  the migration role.
- Each Go program reads only its own setting names. It refuses to start if another role's database URL,
  or the migration URL, is in its environment.

| Role | Used by | Grants | Tenant context |
|---|---|---|---|
| `continuityos_ingest` | Gateway | `agent_credentials` through `by_agent_token_hash` only. Read environments, systems, projects, services and their links. Read and insert `event_inbox`. Insert `event_outbox` | From the credential |
| `continuityos_relay` | Relay | Read `event_inbox` attribute columns, never `data` or the stored envelope. Read and delete `event_outbox`, and update only `publish_attempts` and `parked_at` | **None: reads every tenant** |
| `continuityos_worker` | Event worker | Read `event_inbox`. Read and insert `processed_events`. Read, insert and update `correlation_summaries` and `consumer_attempts` | From the message, then checked |
| `continuityos_app` | Control API | Read `event_inbox` and `correlation_summaries`. Read and insert `agent_credentials`, and update only `revoked_at` and `revoked_by` | From the path, as now |

**Policies and the relay exception:**
- The relay has policies `TO continuityos_relay` on `event_inbox` and `event_outbox` only.
- It cannot insert or change events, add queue rows, or change a queue row's tenant.
- The catalog test names this exception. It fails for any other policy that does not compare the tenant,
  apart from the named pre-tenant policies.

**Credential policy:** `agent_credentials` has its tenant policy `TO continuityos_app` only. The existing
tables' policies apply to every role, and copying that pattern would let the ingest role list its tenant's
credentials once the write transaction sets the tenant. The catalog test asserts this.

**Per-role grants:** the catalog test checks each role's grants, not only `continuityos_app`'s:
- no role can update or delete `event_inbox`;
- only the relay can delete from `event_outbox`.

**The worker:**
- It chooses a tenant from each message, so it is not isolated in the usual sense.
- Row-level security and the composite foreign key refuse a message whose tenant and record do not
  belong together.
- It records only what it reads from the stored event.

### 6. Control API routes

Added to the [ADR-0004 routes](0004-tenant-isolation-and-api-routing.md#7-routes), relative to `/api/v1`:

| Route | Methods | Permission |
|---|---|---|
| `/organizations/{org}/agent-credentials` | GET, POST | `credentials:manage` |
| `/organizations/{org}/agent-credentials/{credentialId}/revoke` | POST | `credentials:manage` |
| `/organizations/{org}/events` | GET | `events:read` |
| `/organizations/{org}/events/{recordId}` | GET | `events:read` |
| `/organizations/{org}/correlations` | GET | `events:read` |

- **Pagination:** lists use signed cursors
  ([ADR-0004, section 9](0004-tenant-isolation-and-api-routing.md#9-pagination-cursors)).
- **Sorting:**
  - Event lists are sorted by event time, then record ID, newest first, and omit `data`.
  - A correlation's timeline is oldest first.
  - Correlations are sorted by their latest event, newest first.
- **Leaked credentials:** event lists can be filtered by the accepting credential, and event detail shows
  it, so the events a leaked credential sent can be found.

### 7. Secrets and untrusted content

- The `Authorization` header is redacted from every log, trace and error.
- The SDK never logs or prints the token, including in errors.
- Task 03 adds a secret-scanning rule for the `cos_agent_` prefix.
- Event `data` is untrusted. It is never logged, never used as a metric label, and never placed on the
  stream or in a dead letter.
- The console renders `data`, `source` and `dataschema` as escaped text only, never as links.

## Consequences

### Positive

- A leaked credential reaches one environment of one organization, until it is revoked or expires.
- The events it sent can be listed by credential and time.
- Revocation is immediate, even for batches already in flight, and cannot be starved.
- No ingestion component can alter a stored event, and no role can read credentials it was not given.
- Every request's cost is bounded before it reaches the database.

### Negative / trade-offs

- **Per-request cost:** two credential reads and an advisory lock per ingest request.
- **Limits:** they are per instance until a shared limiter exists, and there are now eight of them to
  configure.
- **Relay exposure:** the relay can read every tenant's event attributes. It is a separate process with no
  network listener and its own credentials, but a compromise of it reveals attributes such as types and
  correlation IDs across tenants.
- **Viewers:** they can no longer see everything operators and engineers see.
- **Quarantine:** there is no way yet to quarantine events sent with a leaked credential. A follow-up adds
  it through the control API with an audit record.
- **Organizations per user:** nothing limits how many organizations a user can create. This is a
  follow-up before any shared deployment, alongside the sign-in rate limit.

### Security and privacy

- **Threat model:** this decision fills in the rows for stolen agent credentials, malicious events, replay,
  worker privileges, forged stream messages and floods.
- **Bearer tokens:** anyone holding a credential can send events as that producer until it is revoked.
  Shared environments need TLS.

### Data and compatibility

- **`agent_credentials`:** follows specification section 12.1, adding `name`, `created_by` and
  `revoked_by`. Scopes are fixed to `events:write` for now.
- **Scope fields:** specification section 10.2 lists the tenant and scope fields as required. Here they
  are optional and must match.
- **Rate limit default:** the default `TENANT_INGEST_RATE_PER_MINUTE` changes from 600 to 1,800.

### Operations and recovery

- **Existing setups:** `make db-bootstrap` creates the three roles on existing volumes without deleting
  data. `make setup` adds their passwords to an existing `.env`.
- **Runbook:** revoking a leaked credential, and listing the events it sent.

### Cost

PostgreSQL features only.

## Validation plan

- **Permissions:**
  - Every role is tested against both new permissions.
  - The route test requires a cross-tenant case for each new route.
- **Catalog:**
  - It passes with the relay exception, and fails if a second exception is added.
  - It fails if any role gains a forbidden grant.
- **Roles:** each new role, and each Go program's settings, is refused at startup if it has any forbidden
  property.
- **Credentials:**
  - Malformed, unknown, expired, revoked, archived-scope and Keycloak tokens are all refused.
  - A credential naming another organization's environment, or an unlinked service, returns 404.
  - Creating one under an archived project or system returns 409.
- **Races:**
  - Parallel creates at 19 active credentials give exactly 20.
  - A batch holding the shared lock makes a revocation, through the control API's own code, wait. No
    event commits after the revocation commits.
  - A revocation during continuous concurrent ingestion commits within its timeout, and every later batch
    is refused.
- **Mismatches:** an event naming another organization, project, system, environment or service is
  rejected alone.
- **Limits:**
  - Each limit refuses with 429 at its threshold.
  - Duplicates and rejected events count.
  - Random tokens neither create nor reset credential buckets.
  - Two organizations flooding cannot refuse a third.
  - A producer with a wrong token cannot lock out a valid one at the same address.
- **Secrets:** no known test token or its hash appears in logs, audit records, idempotency records or
  responses.
