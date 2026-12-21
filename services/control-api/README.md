# control-api

Node.js and TypeScript API for tenants, the registry and, later, contracts, policy and approvals.
Design: [ADR-0003](../../docs/adr/0003-control-api-technology-stack.md) and
[control plane architecture](../../docs/architecture/control-plane.md).

_Status: token checks, tenant isolation, organizations, members, invitations, the registry (projects,
systems, environments and services), role permissions, audit records and idempotent creation exist._

## Commands

Run from the repository root.

| Command | Purpose |
|---|---|
| `make api` | Run on <http://127.0.0.1:8080> and restart on changes |
| `make migrate`, `make migrate-down` | Apply all migrations, or undo the latest |
| `make test-integration` | Database tests; needs `make infra-up` or `make db-bootstrap` first |
| `make seed` | Demo data through the API while `make api` runs: Acme Retail, bob by invitation, sample-commerce. Safe to run again |
| `make test-keycloak` | Real sign-in against the local Keycloak. Not run in CI; needs `make keycloak-bootstrap` first |
| `make openapi` | Regenerate [openapi.json](../../docs/api/openapi.json) and the console's [API client](../../packages/api-client) after changing a route |
| `make check` | All checks, including a stale `openapi.json` or API client |

## Layout

| File | Purpose |
|---|---|
| `src/main.ts` | Startup and shutdown |
| `src/app.ts` | Server limits, error handling and route registration |
| `src/config.ts` | Every setting the process may receive |
| `src/errors.ts` | Error codes and the response envelope |
| `src/logging.ts` | Log format and the allowlist of fields |
| `src/telemetry.ts`, `src/http-telemetry.ts` | Traces, metrics and one log line per request |
| `src/auth/` | Token verification and the hook that protects routes |
| `src/auth/authorization.ts`, `src/auth/permissions.ts` | Membership checks, locks and the permission matrix |
| `src/audit.ts`, `src/pagination.ts` | Audit records and signed page cursors |
| `src/idempotency.ts` | Stores results so that a retried request runs only once |
| `src/database.ts` | Connection pool and the only access to tenant data |
| `src/database-schema.ts` | Table types; keep in step with `migrations/` |
| `migrations/` | SQL migrations, each with a `Down Migration` section |
| `integration/` | Database tests, run as the runtime role |
| `integration-keycloak/` | Sign-in tests against a real Keycloak |
| `src/modules/` | One directory per feature |

## Rules for new code

- **Routes:** declare Zod schemas for all input and every response, with `default: errorEnvelope`.
  Use `z.strictObject` for input so that unknown fields are rejected.
- **Protection:** register routes inside the authenticated scope in `app.ts`. A test fails if any
  documented route except the health checks works without a token. Get the caller from `currentUser`.
- **Errors:** throw `AppError` with a code from `errors.ts`. Anything else becomes a generic 500.
  Never rename a published code.
- **Logs:** a field not listed in `logging.ts` is dropped. Error messages appear only when
  `APP_ENV=local`, because they can contain user input. Do not put data in the log message itself;
  the allowlist cannot filter it.
- **Settings:** add them to `config.ts` and `.env.example`. `make api` passes on only declared settings,
  which keeps database administrator credentials out of this process.

- **Organization data:** use `authorizeRead` and `authorizeWrite`. They check membership and permission
  inside the transaction. Call `recordAudit` in every change. Follow the lock order in
  [ADR-0004](../../docs/adr/0004-tenant-isolation-and-api-routing.md#3-authorized-transaction).
- **Creations:** every `POST` that creates something declares `idempotencyHeaders` and runs its change
  through `idempotency.run`, inside the authorized transaction and after the membership lock.
- **Children of archivable records:** lock the parent with `FOR SHARE` and check its status before
  inserting, as `createSystem` does. The foreign key alone lets a child into an archived parent.
- **Limits:** count under the organization lock (`lockOrganization: true`), as `createService` does.
- **Unique values:** let the constraint decide and map it with `violatesUnique`. A read beforehand
  races with a parallel request.
- **New organization routes:** add them to `ROUTES` in `integration/access.test.ts`. The tests fail until
  you do, and then check every role and an outsider.
- **Queries:** other code uses `withTenant` or `withUser`. `withIdentity` only finds the signed-in user. Filter by `tenant_id` as well, and check membership inside
  the transaction. Setting a tenant is not proof of access.
- **Tables:** every table needs `tenant_id`, enabled and forced row-level security, a tenant policy,
  keys that include `tenant_id`, and only the grants it needs. `integration/isolation-catalog.ts`
  enforces this.

Set `OTEL_TRACES_EXPORTER=console` or `OTEL_METRICS_EXPORTER=console` in `.env` to print telemetry.

OpenTelemetry packages must share one version. 3.1.2 is used because 3.2.0 was published one day
before this was written, and pnpm's release-age check rejects packages that new.
