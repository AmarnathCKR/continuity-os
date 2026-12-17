# ADR-0004: Tenant isolation, authorization and API routing

- Status: Accepted
- Date: 2026-12-17
- Decision owners: Repository owner
- Related issue/PR: Milestone 1, [task 01](../planning/milestone-1-control-plane.md)

## Context

Every organization shares one PostgreSQL database. A mistake in one query, route or migration must
not expose another organization's data, and access must stop as soon as it is revoked.

The specification addresses resources by ID alone (`/projects/{projectId}`), which forces a lookup
across tenants before the tenant is known. The current local setup also runs migrations as the
PostgreSQL superuser, which bypasses row-level security (RLS).

The design was tested on PostgreSQL 18.7 on 2026-12-17, using separate migration and runtime roles:

| Scenario | Without the rule | With the rule |
|---|---|---|
| Access revoked while that member's write is running | **The write landed after the revocation**, even with the check in the same transaction | `FOR SHARE` on the membership: the revocation waits for the write |
| Write starts while a revocation is committing | – | `FOR SHARE` waits, then finds no active membership |
| Two owners demote each other | Deadlock | Organization lock first: one succeeds, the other gets 403 |
| Demotion during the target's own write | Deadlock with `FOR UPDATE` | `FOR NO KEY UPDATE`: both complete |
| Project archived while a system is being created | System added to an archived project; the foreign key alone does not stop it | `FOR SHARE` on the project: rejected |
| 10 parallel creates at 99 of 100 services | 102 services | Organization lock: exactly 100 |
| 5 parallel requests with one idempotency key | – | One execution, four replays |
| One invitation accepted twice at once | – | One membership, one rejection |

## Decision drivers

- Fail closed when tenant context is missing.
- Authorization and the protected change must be atomic.
- Isolation must survive one forgotten filter.
- Rules must be testable as the real runtime role.

## Considered options

### Routes

- **Organization in the path (chosen).** The requested scope is explicit and checked once.
- **Resource ID only, as specified.** Shorter, but each request needs an unscoped lookup first.
- **Tenant header.** Prohibited by specification section 11.5.

### Isolation

- **Shared tables with RLS and explicit filters (chosen).**
- **Application filters only.** One missing filter leaks data.
- **Schema or database per tenant.** Stronger separation, but migrations and pooling grow with tenants.

### Concurrency

- **Read committed with explicit locks (chosen).** Predictable, with a short documented lock order.
- **Serializable isolation.** Fewer rules to remember, but any transaction can fail and need a retry.
- **Same-transaction check without locks.** Rejected: the first test above shows that it still races.

## Decision

### 1. Database roles

```mermaid
flowchart TD
  B[Bootstrap superuser<br/>one-time local setup] --> M[continuityos_migrator<br/>owns schema and tables]
  B --> A[continuityos_app<br/>runtime queries only]
  M -- explicit grants per table --> A
```

| Property | Bootstrap superuser | `continuityos_migrator` | `continuityos_app` |
|---|---|---|---|
| Used for | Creating roles and databases | Migrations | API queries |
| Superuser or `BYPASSRLS` | Yes | No | No |
| Creates roles or databases | Yes | No | No |
| Owns tables | No | Yes | No |
| Subject to RLS | No | Yes, through `FORCE` | Yes |

- Tables live in a dedicated `continuityos` schema. `PUBLIC` loses access to the `public` schema and to
  the `keycloak` database.
- The runtime role is not a member of the migration role and receives no default privileges.
- The API refuses to start if its role is a superuser, has `BYPASSRLS`, owns a table or is a member of
  the migration role.
- The API process receives only its own database URL, never the bootstrap or migration credentials.
- A migration that must change tenant data sets tenant context, or removes and restores `FORCE` within
  its own transaction.

### 2. Row-level security

Every table with `tenant_id`, plus `organizations`, has RLS enabled **and forced**.

- Policies compare against `nullif(current_setting('app.tenant_id', true), '')::uuid`. The setting
  becomes an empty string after a transaction ends, so `nullif` is required.
- `USING` and `WITH CHECK` apply to every granted command. `DELETE` is not granted in Milestone 1.
- Context is always transaction-local. Application queries still filter by `tenant_id`.
- Relationships use composite foreign keys such as (`tenant_id`, `project_id`). These enforce
  integrity; they do not stop a privileged administrator who disables constraints.

Some reads happen before a tenant is known. Each has one narrow policy:

| Context setting | Allows |
|---|---|
| `app.user_id`, only when no tenant is set | Reading one's own memberships and those organizations |
| `app.oidc_issuer` and `app.oidc_subject` | Reading and writing one's own user row |
| `app.invitation_token_hash` | Reading the one invitation with that hash |

Within a tenant, member lists may read the user rows of that tenant's members.

### 3. Authorized transaction

```mermaid
sequenceDiagram
  participant R as Request
  participant A as Control API
  participant D as PostgreSQL
  R->>A: Organization ID and access token
  A->>A: Verify token, validate ID format
  A->>D: BEGIN, set user and tenant context
  A->>D: Read active membership, without a lock
  Note over A,D: No membership: 404
  A->>D: Writes only: lock in the order below, then re-read membership
  A->>A: Check the permission
  Note over A,D: Missing permission: 403
  A->>D: Tenant-scoped query
  A->>D: Audit record, if required
  A->>D: COMMIT
```

The organization ID in the URL is a requested scope, not proof of access. The unlocked read stops
non-members from taking locks; the locked re-read is the authoritative check for writes.
Memberships are never cached. A read that began before a revocation may finish.

**Lock order.** Skip what is not needed, but never reorder:

1. Organization, `FOR NO KEY UPDATE`: member changes, invitation acceptance and service creation.
2. Caller's membership, `FOR SHARE`: every write.
3. Target membership or invitation, `FOR UPDATE`.
4. Idempotency key.
5. Project, system, then environment: `FOR SHARE` as a parent, `FOR NO KEY UPDATE` when changed.

Statement, lock and idle-transaction timeouts bound every wait. A deadlock rolls back and may be
retried once, because these transactions have no external side effects.

### 4. Permissions

| Permission | owner | admin | operator | engineer | viewer | auditor |
|---|---|---|---|---|---|---|
| `organization:read` | yes | yes | yes | yes | yes | yes |
| `organization:update` | yes | yes | | | | |
| `members:read` | yes | yes | yes | yes | yes | |
| `members:manage` | yes | yes | | | | |
| `owners:manage` | yes | | | | | |
| `registry:read` | yes | yes | yes | yes | yes | |
| `registry:write` | yes | yes | | | | |

`operator`, `engineer` and `viewer` have **identical** permissions in Milestone 1. The names are reserved
for experiments, contracts and recovery. The console must say so when a role is chosen. `auditor`
gains audit access when an audit API exists.

### 5. Owners and members

- An organization may have several owners and always has at least one active owner.
- Only an owner may promote a member to owner, or change or disable an owner. An admin who tries gets
  403, including for their own membership.
- An owner may step down only if another active owner remains; otherwise 409 `LAST_OWNER`.
- "Active owner" means an active membership. The API cannot see an account disabled in Keycloak.
- One-step ownership transfer is a separate future feature.
- When a member loses `members:manage`, their pending invitations are revoked in the same transaction.

### 6. Invitations

1. Generate a 256-bit random token. Store only its SHA-256 hash, with the email, role and expiry.
   A fast hash is sufficient because the token is random, not a password.
2. Show the link once. The token is in the URL fragment, which browsers do not send to servers.
3. The invitee signs in. Keycloak must report a verified email that matches, ignoring case.
4. In one transaction: lock the organization, lock the invitation, re-check that it is pending and
   unexpired, create the membership, mark it accepted and write the audit record.

- Expiry defaults to 72 hours and is set by the server.
- `owner` cannot be invited. Admins may invite any other role.
- Unknown, expired, revoked, used and wrong-email invitations all return 404 `INVITATION_INVALID`. The
  specific reason is logged without the token or email.
- An invitation never changes an existing membership. A disabled member must be re-enabled.
- Replaying an invitation request returns the invitation without its link. Revoke and reissue it if
  the link was lost.

### 7. Routes

Paths are relative to `/api/v1`. `{org}` is the organization ID.

| Route | Methods |
|---|---|
| `/me`, `/me/organizations` | GET |
| `/organizations` | POST |
| `/organizations/{org}` | GET, PATCH |
| `/organizations/{org}/members` | GET |
| `/organizations/{org}/members/{memberId}` | PATCH |
| `/organizations/{org}/members/invitations` | GET, POST |
| `/organizations/{org}/members/invitations/{invitationId}/revoke` | POST |
| `/invitations/accept` | POST |
| `/organizations/{org}/projects` | GET, POST |
| `/organizations/{org}/projects/{projectId}` | GET, PATCH |
| `/organizations/{org}/systems` | GET, POST |
| `/organizations/{org}/systems/{systemId}` | GET, PATCH |
| `/organizations/{org}/environments` | GET, POST |
| `/organizations/{org}/services` | GET, POST |
| `/health/live`, `/health/ready` | GET |

A resource in another organization returns the same 404 as one that does not exist. Archiving is a
`PATCH` of `status`. Archived projects and systems reject new children with 409.

### 8. Idempotency

- Every `POST` that creates a record requires `Idempotency-Key`.
- Keys are unique per organization, user, operation and key, so one member cannot replay another's
  response. Organization creation has no tenant yet and uses a separate table keyed by user.
- The key, a hash of the request and the result commit with the change. A failed request leaves no key.
- The same key with a different request returns 409. Authorization runs before any replay.
- Keys are kept for 24 hours. Secrets are never stored in the result.
- Accepting an invitation needs no key. If the user who accepted it repeats the request, they get the
  existing membership; anyone else gets `INVITATION_INVALID`.

### 9. Pagination cursors

A cursor is signed with HMAC-SHA256 and contains its version, route, organization, filter hash, sort,
direction and last position. Any mismatch returns 400 `INVALID_CURSOR`. A cursor grants nothing: every
page repeats the authorized transaction, and the tenant always comes from the path.

### 10. Audit

Organization, member, invitation and registry changes write an audit record in the same transaction.
The runtime role can only insert audit rows. Records hold IDs and changed field names, not emails or
tokens. Denied attempts roll back, so they go to the structured log instead.

### 11. Environments and service limit

- Environment kind is `sandbox`, `development`, `test` or `staging`, enforced by the API schema and a
  database check. `production` is rejected.
- `TENANT_MAX_REGISTERED_SERVICES` (100) is counted while holding the organization lock.

## Consequences

### Positive

- Missing context returns no rows, and a forgotten filter cannot cross tenants.
- Revocation applies to the next write without a cache delay.
- Owner, limit and archive rules hold under concurrency.

### Negative / trade-offs

- Every request needs a transaction and a membership read, which uses pool connections.
- Member changes and service creation are serialized within one organization.
- Developers must follow the lock order. Tests cover the known races, not every future one.
- Data migrations are harder under forced RLS.

### Security and privacy

- RLS protects against application mistakes. It does not protect against someone holding the
  migration or bootstrap credentials, or against code that deliberately sets another tenant.
- A leaked invitation link is useless without the matching verified email account.

### Data and compatibility

The routes differ from the specification before any client exists. All differences are listed in the
[control plane architecture](../architecture/control-plane.md#differences-from-the-specification).

### Operations and recovery

Existing local volumes lack the migration role, because role setup runs only on first start. Task 03
must provide a repeatable bootstrap command that does not delete data.

### Cost

PostgreSQL features only. No new service.

## Validation plan

All integration tests connect as `continuityos_app`.

- A catalog test fails if any table with `tenant_id` lacks enabled and forced RLS, a policy or a
  tenant-consistent foreign key, or is owned by the runtime role.
- A route test fails if any tenant route has no cross-tenant case.
- Every role is tested against every permission.
- Every row of the concurrency table above becomes a permanent test.
- A reused pooled connection shows no rows when context is missing.
- An admin promoting anyone to owner gets 403. The last owner cannot step down.
- Invitations: expired, revoked, reused, unverified email and wrong email.
- Cursors: tampered, from another organization, and with changed filters.

Revisit if one organization's write volume makes its lock a measured bottleneck.
