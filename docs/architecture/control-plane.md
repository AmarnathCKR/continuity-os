# Control plane architecture (target)

**Partly built.** The API skeleton, database roles, tenant isolation, access-token checks and
organizations, members, invitations, the registry, and the console's sign-in, sessions, registry and
member pages exist. End-to-end tests and seed data (task 12) do not. See the [plan](../planning/milestone-1-control-plane.md) for progress. This page
describes the Milestone 1 target in
[ADR-0003](../adr/0003-control-api-technology-stack.md),
[ADR-0004](../adr/0004-tenant-isolation-and-api-routing.md) and
[ADR-0005](../adr/0005-authentication-and-browser-sessions.md), all accepted.

```mermaid
flowchart LR
  B[Browser] -- session cookie --> C[Console server<br/>Next.js BFF :3000]
  B -- sign-in page --> K[Keycloak :8081]
  C -- code exchange, refresh --> K
  C -- encrypted sessions --> R[(Redis)]
  C -- access token, trace context --> A[Control API :8080]
  A -- signing keys --> K
  A -- continuityos_app, forced RLS --> P[(PostgreSQL)]
  M[Migrations] -- continuityos_migrator --> P
```

## Ownership

| Component | Owns | If it fails |
|---|---|---|
| Console server | Browser sessions, sign-in flow | The console is unavailable |
| Control API | Tenant data, authorization, audit, OpenAPI document | Tenant operations are unavailable |
| Keycloak | Accounts, passwords, token signing | No new sign-ins; existing access ends within 5 minutes |
| Redis | Temporary session storage | Requests are denied; users sign in again if data is lost |
| PostgreSQL | All durable data | API requests fail; readiness reports it |

## Where to find each rule

| Topic | Location |
|---|---|
| Database roles and row-level security | [ADR-0004, sections 1 and 2](../adr/0004-tenant-isolation-and-api-routing.md#1-database-roles) |
| Transaction and lock order | [ADR-0004, section 3](../adr/0004-tenant-isolation-and-api-routing.md#3-authorized-transaction) |
| Permission matrix | [ADR-0004, section 4](../adr/0004-tenant-isolation-and-api-routing.md#4-permissions) |
| Routes | [ADR-0004, section 7](../adr/0004-tenant-isolation-and-api-routing.md#7-routes) |
| Sessions and token checks | [ADR-0005](../adr/0005-authentication-and-browser-sessions.md#decision) |

## Differences from the specification

`PROJECT_SPEC.md` is unchanged. Where they differ, the accepted ADRs take precedence over it.

| Spec section | Specification | Decision | Reason |
|---|---|---|---|
| 11.2 | `/projects/{projectId}` and similar, with the organization as a parameter | `/organizations/{org}/projects/{projectId}` | Tenant is explicit before any lookup |
| 11.2 | `GET /organizations` | `GET /me/organizations` | It lists the caller's own organizations |
| 11.2 | Only creates invitations | Adds list, revoke and accept | Members could not otherwise join |
| 11.2 | Client sets `expiresAt` | Server sets expiry | Clients cannot extend an invitation |
| 12.1 | Migration role not defined | Dedicated migration role | Superusers bypass RLS |
| 12.1 | `slug` on `organizations`, uniqueness not stated | Not unique | A conflict would reveal that another organization exists |
| 11.2 | `PATCH` organization takes `name` and `settings` | `name` only | No settings are defined yet |
| 12.1 | `users.email` | Stored only if Keycloak has verified it | Other members see it, so it must not be a claim anyone can make |
| 19 | No signing-key address | `OIDC_JWKS_URL` | The address comes from configuration, never from a token |
| 19 | One database URL and user | Separate URLs and fixed role names for migrations and services | Migrations must grant access to a known role |
| 12.1 | RLS enabled | RLS enabled and forced | Table owners otherwise bypass it |
| 12.1 | `users` identified by OIDC subject | Issuer plus subject | Subjects are unique only within an issuer |
| 12.1 | No `status` on `systems`, no `tags` on `services` | Both added | The API in section 11.2 uses them |
| 12.1 | `owner` on `systems`, type not stated | Free text, optional | A team or person; members are not referenced, so leaving the organization changes nothing |
| 11.1 | Lists take `sort` and `order` | `order` only; projects and systems are ordered by creation | There is one sort key so far |
| 12.1 | No service-to-environment link | `service_environments` table | REG-003 requires it |
| 12.1 | `metadata` on `services` | Not added | No use is defined yet; `owner` and `tags` cover registration |
| 12.2 | Environment and service names, uniqueness not stated | Lowercase names, unique within their system | Agents and events will refer to them by name |
| 12.1 | No invitation or idempotency tables | `invitations`, `idempotency_keys`, `user_idempotency_keys` | Required by the API rules |
| 12.2 | Idempotency key unique per tenant and operation | Also per user | One member cannot replay another's response |
| 12.1 | Kinds `local`, `dev`, `test`, `sandbox`, `staging`, `production` | `sandbox`, `development`, `test`, `staging` | Production is out of scope for Milestone 1 |
| 16.1 | API checks required scopes | Checks audience and authorized party | There is one client and no separate API scopes yet |
| 19 | `NEXT_PUBLIC_API_BASE_URL`, `CORS_ALLOWED_ORIGINS` | Server-only API address; no CORS | The browser never calls the API |
| 20 | Local development over HTTP, browsers not stated | Chrome and Firefox; Safari needs HTTPS | Safari refuses `__Host-` cookies on `http://localhost`, and ADR-0005 allows no weaker cookie |
| 21.1 | Disposable containers for integration tests | Disposable databases on the Compose server | Same isolation between runs without another dependency |
| 7 | Vitest or Jest | Node's test runner for the API, Vitest for the console | Follows the existing scripts |
| 26 | Logs, metrics and traces for each feature | Instrumented, but not collected or displayed | The observability stack is a later milestone |
