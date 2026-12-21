# Milestone 1 plan: control plane

Status: complete. The gate below was met on 2026-12-17, and tasks 01 to 12 are done. `make test-e2e`
runs the outcome below across the whole local stack.

**Outcome:** a user signs in, creates an organization, adds members and registers a project, system,
environments and services. No other organization can see or change them.

Covers IAM-001 to IAM-004 and REG-001 to REG-003. Design and
[specification differences](../architecture/control-plane.md) are documented separately.

## Not included

- Organization SSO settings, agent credentials and one-step ownership transfer
- Dependencies and the service map
- Contracts, events, experiments and recovery
- Audit viewing, email delivery, hard deletes and production environments
- Editing environments or services after registration, which the specification does not define
- Telemetry collector, dashboards and alerts

## Gate before application code

- [x] ADR-0003, ADR-0004 and ADR-0005 reviewed and accepted by the repository owner
- [x] [Control plane architecture](../architecture/control-plane.md) approved
- [x] [Permission matrix](../adr/0004-tenant-isolation-and-api-routing.md#4-permissions) approved
- [x] [Database security model](../adr/0004-tenant-isolation-and-api-routing.md#1-database-roles) approved
- [x] Acceptance criteria below approved
- [x] Local-only, zero-cost development confirmed

## Tasks

Each task is one branch and one pull request. Every task must also pass `make check`.

| ID | Task | Size | Needs |
|---|---|---|---|
| 01 | Architecture decisions | S | – |
| 02 | API skeleton and telemetry foundation | M | 01 |
| 03 | Database roles, migrations and tenant isolation | L | 02 |
| 04 | Authentication and user provisioning | M | 03 |
| 05 | Organizations, permissions and audit | M | 04 |
| 06 | Idempotency | S | 05 |
| 07 | Members and invitations | L | 06 |
| 08 | Projects and systems | M | 06 |
| 09 | Environments and services | M | 08 |
| 10 | Console sign-in and sessions | L | 04 |
| 11 | Console pages and API client | L | 07, 09, 10 |
| 12 | End-to-end tests, seed data and documentation | M | 11 |

### 01. Architecture decisions

- The three ADRs cover every decision and correction from the architecture review.
- The repository owner has accepted all three.

### 02. API skeleton and telemetry foundation

Areas: `services/control-api`, root scripts and TypeScript configuration.

- Invalid configuration stops startup without printing secrets.
- Every response has a request ID, and every error uses the standard envelope and a stable code.
- Request duration and trace context are confirmed with an in-memory exporter. Nothing is exported by default.
- Logs never contain known test secrets.
- `openapi.json` is generated, and a stale file fails `make check`.
- Resolved risk: OpenTelemetry 3.x replaces `sdk-trace-node` with `sdk-trace`, so one 3.1.2 set works together.

### 03. Database roles, migrations and tenant isolation

Areas: `infrastructure/compose/postgres`, migrations, API data access, `Makefile`, `create-env.ts`, CI.

- Migrations run as `continuityos_migrator`. Only bootstrap uses the superuser.
- A repeatable bootstrap command updates existing local volumes without deleting data.
- `make setup` adds missing settings to an existing `.env` without changing current values.
- The API refuses a superuser, `BYPASSRLS`, table-owning or migration-role connection, and never
  receives those credentials.
- The catalog test fails for any tenant table without forced RLS, a policy or tenant-consistent keys.
- Reads and writes without context fail closed, including on reused pooled connections.
- Pool metrics are recorded. Each migration is tested down and up.
- Risk: a test that connects as the wrong role can pass falsely, so the suite checks its role first.

### 04. Authentication and user provisioning

Areas: API authentication, `/me`, Keycloak realm, local user seed.

- Every invalid-token case in ADR-0005 is rejected. Tokens signed with a rotated key are accepted.
- Concurrent first requests create exactly one user.
- The realm client is confidential with refresh rotation, and existing local realms have an update path.
- Local users are seeded with a password from `.env`.
- Risk: an unreachable key endpoint must give 503, not acceptance.

### 05. Organizations, permissions and audit

- `GET /me/organizations` lists the caller's organizations with signed cursors. Moved from task 04,
  because no organization could exist before this task.
- The organization, its first owner and the audit record commit together or not at all.
- Membership and permission are checked in the same transaction as the operation.
- Every role is tested against every permission.
- The runtime role cannot read, change or delete audit rows.
- The route test fails if a tenant route has no cross-tenant case.
- **Race:** revocation during a write either waits for it or causes it to be rejected.

### 06. Idempotency

- `POST /organizations` starts requiring `Idempotency-Key`. Task 05 added the route without it.
- Parallel requests with the same key execute once and return the same result.
- The same key with a different body returns 409. A failed request can be retried.
- Keys cannot be replayed by another user, another organization or a revoked member.
- Follow-up: expired keys are reused but never deleted, because the runtime role cannot delete. Add a
  cleanup job before key volume matters.

### 07. Members and invitations

- An admin who promotes anyone to owner, or changes an owner, gets **403**.
- An owner can promote another owner. The last active owner cannot step down.
- Expired, revoked, reused, unverified and wrong-email invitations are rejected alike.
- Raw tokens never appear in the database, logs, audit records or server-visible URLs.
- **Race:** two owners demoting each other leaves at least one owner, with no deadlock.
- **Race:** two acceptances of one invitation create one membership.

### 08. Projects and systems

- Parent IDs from another organization return 404.
- Slugs are unique within an organization.
- Cursors that are altered, or reused with another organization, filter or sort, return 400.
- **Race:** a system can never be added to an archived project.

### 09. Environments and services

- `production` is rejected by both the API and the database.
- A service cannot link to another system's environment.
- **Race:** parallel creates at 99 services produce exactly 100.

### 10. Console sign-in and sessions

Areas: `apps/console` server code.

- Every sign-in, session, CSRF and outage case in ADR-0005 passes.
- Parallel requests with an expired token refresh exactly once.
- No token appears in browser storage, page source, bundles or URLs.
- The security review has no unresolved high-severity finding.
- Risk: highest security exposure in the milestone.

### 11. Console pages and API client

Pages: organization setup and switcher, members and invitations, projects, system detail.

- Switching organization cancels active requests and clears cached tenant data before new data appears.
- Cache keys contain the organization ID.
- Loading, empty, error and permission-denied states exist, and all actions work by keyboard.
- Role selection states that operator, engineer and viewer are currently identical.
- Split into two pull requests if it is too large to review.

### 12. End-to-end tests, seed data and documentation

- From a clean clone, the documented commands start everything.
- The browser test signs in, creates an organization, invites a second user, and registers
  `sample-commerce` with a `sandbox` environment. An outsider is refused.
- The full cross-tenant and concurrency suites pass.
- README, runbook, threat model, roadmap and OpenAPI match the result.

## Test coverage

| Concern | Unit | Integration | Browser |
|---|---|---|---|
| Token validation | 04 | 04 | 12 |
| Permissions | 05 | 05, 07, 08, 09 | 12 |
| Tenant isolation | – | 03, then every route | 12 |
| Races and retries | – | 04 to 09 | – |
| Sessions and CSRF | 10 | 10 | 12 |
| Secret redaction | 02 | 02, 07, 10 | 12 |

## Configuration changes

Added by the task that first needs them, with placeholders in `.env.example`:

| Setting | Task |
|---|---|
| `MIGRATOR_DB_PASSWORD`; `DATABASE_MIGRATOR_URL` replaces `DATABASE_MIGRATION_URL`; `APP_DB_USER` removed because role names are fixed | 03 |
| `OIDC_CLIENT_SECRET`, `OIDC_JWKS_URL`, `DEV_USER_PASSWORD` | 04 |
| `INVITATION_TTL_HOURS` (72) | 07 |
| `CURSOR_SIGNING_KEY` | 05 |
| `IDEMPOTENCY_KEY_RETENTION_HOURS` (24) | 06 |
| `TENANT_MAX_REGISTERED_SERVICES` (100), already in `.env.example`, now read by the API | 09 |
| `CONSOLE_URL`, `SESSION_ENCRYPTION_KEY`, `SESSION_IDLE_MINUTES` (30), `SESSION_ABSOLUTE_HOURS` (10); optional `SESSION_PREVIOUS_ENCRYPTION_KEY` during a key rotation | 10 |
| `CONTROL_API_BASE_URL` replaces `NEXT_PUBLIC_API_BASE_URL`; `CORS_ALLOWED_ORIGINS` removed | 10 |

## Rollback

No application data exists yet. Until Milestone 1 ships, revert the pull request and run the migration's
`down`. Later migrations must be compatible with the previous API version.

## Decisions made at the gate

- The API prefix is `/api/v1`, as in the specification and `.env.example`.
- Accepting the ADRs also settled these: operator, engineer and viewer are offered with a notice that
  they are identical; idempotency keys last 24 hours; losing `members:manage` revokes a member's
  pending invitations; sessions end after 30 idle minutes or 10 hours.

- Organization slugs are not globally unique (decided before task 03).
- Task 11 builds pages with Tailwind CSS and native HTML controls, with no component library until a
  widget needs one. It ships as 11a (API client, organization setup and switcher, projects, system
  detail) and 11b (members, invitations and invitation links), decided on 2026-12-19.
- Local sign-in must work in Chrome and Firefox (U7, settled in task 10). Safari refuses `__Host-`
  cookies on `http://localhost`, so it needs HTTPS; the cookies keep their prefix, and a browser test
  checks that sign-in fails safely there.

## Unresolved decisions

None.
