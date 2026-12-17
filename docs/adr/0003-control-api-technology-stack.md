# ADR-0003: Control API technology stack

- Status: Accepted
- Date: 2026-12-17
- Decision owners: Repository owner
- Related issue/PR: Milestone 1, [task 01](../planning/milestone-1-control-plane.md)

## Context

Milestone 1 adds the first application code: a Node.js control API over PostgreSQL. The
specification fixes Node.js, TypeScript, Zod and OpenAPI, and leaves NestJS or Fastify open
(sections 7 and 28). Two repository facts constrain the choice: TypeScript is pinned to 7.0.2, and
scripts already run as `.ts` files directly on Node 24 without a build.

The following was tested in throwaway projects on 2026-12-17:

| Check | Result |
|---|---|
| Decorators, run directly by Node 24 | Syntax error, so NestJS would need a compile step |
| Fastify 5.12.10, `fastify-type-provider-zod` 7.0.0 and Zod 4.6.7 | Type-checks on TypeScript 7 and runs without a build |
| Unknown request field, or an environment kind of `production` | Rejected with 400 |
| Response field missing from the response schema | Removed before sending |
| OpenAPI from the same schemas, then `openapi-typescript` 7.13.0 | Types generated, with TypeScript 5.9.3 installed only in the client package |
| Next.js 16.5.3 with TypeScript 7.0.2 | Builds and reports type errors |

## Decision drivers

- Row-level security must stay visible and reviewable as SQL.
- One definition of each API shape, with no duplicated validation.
- Few build steps and dependencies for a very small team.
- Traces and metrics must be possible later without rewriting request handling.
- Free and local only.

## Considered options

### Framework

- **Fastify (chosen).** Small, runs directly on Node, and has schema-based validation and
  serialization. It imposes no module structure, so the repository must define its own.
- **NestJS.** Gives structure and dependency injection, but needs decorators, a build step and more
  packages.

### Data access

- **Kysely on `pg` (chosen).** Typed SQL with explicit transactions and no hidden queries.
- **Drizzle.** Also workable, but it encourages declaring the schema in TypeScript, which would
  duplicate the SQL that defines policies and grants.
- **Plain `pg`.** Fewest packages, but column and result mistakes surface only at run time.

### Migrations

- **SQL files run by `node-pg-migrate` (chosen).** Policies, grants and constraints are reviewed as SQL.
- **Generated migrations.** Less typing, but the generated output hides security-relevant statements.

### Telemetry

- **Instrument now, export nothing by default (chosen).**
- **Full Prometheus, Grafana and Tempo stack now.** Too much for one service.
- **Logs only.** Adding trace context and metrics later would touch every request path.

## Decision

### Stack

Use Fastify, Zod, Kysely, `pg` and `node-pg-migrate`, all MIT licensed. Node runs the API's TypeScript
directly. Exact versions are pinned in the lockfile when task 02 installs them.

### One schema, four uses

Each route declares Zod schemas for its parameters, query, body and every response. Nothing else
may define an API shape.

```mermaid
flowchart LR
  Z[Zod schemas in the route module] --> V[Request validation]
  Z --> S[Response serialization]
  Z --> T[Handler types]
  Z --> O[docs/api/openapi.json] --> C[packages/api-client types]
```

- `fastify-type-provider-zod` supplies the validator, the serializer and the OpenAPI transform.
- Request objects are strict: an unknown field is an error. This blocks mass assignment, including
  an injected `tenantId`.
- A response that does not match its schema becomes a generic 500 and is logged. Undeclared fields
  are never sent.
- `docs/api/openapi.json` is generated and committed. `make check` fails if it is out of date.
- The console uses the generated types and displays the server's validation errors. It does not
  copy the rules.
- Database constraints and domain rules are separate protections, not duplicates of the API schema.

### Module boundaries

Each module separates routes (parse, call, map), application services (authorize, transact) and
domain rules. Domain code imports neither Fastify nor Kysely.

### Errors

Every error uses the envelope in specification section 11.4, with a stable `code` and the request
ID. Each error also has one class for logs and metrics: `validation`, `authentication`,
`authorization`, `not_found`, `conflict`, `dependency` or `internal`.

### Telemetry foundation

| Included in Milestone 1 | Deferred |
|---|---|
| Structured JSON logs with request, trace and span IDs | Collector, Prometheus, Grafana, Loki, Tempo |
| W3C trace context from the console server to the API | Dashboards and alerts |
| HTTP request duration by method, route template and status | Business metrics |
| Database pool: used, idle and waiting connections | Trace storage |
| Error class on logs and metrics | |

- Exporters default to `none`. `.env.example` already names an OTLP endpoint, but no collector runs
  there, so exporting by default would only produce errors.
- Metric labels never contain tenant, user or resource IDs. Logs may contain the tenant ID.
- Logs use an allowlist of fields. Authorization headers, cookies, tokens, invitation links,
  passwords, emails and request bodies are never logged.
- The console server discards trace headers sent by browsers and starts its own trace.

### Tests

The API uses Node's built-in test runner, as the repository scripts do. Integration tests create a
throwaway database on the Compose PostgreSQL server. The console uses Vitest because Node cannot run
JSX directly, and Playwright covers end-to-end tests.

## Consequences

### Positive

- One schema drives validation, serialization, types and documentation.
- Security-relevant SQL appears in the diff.
- Development and tests need no API build.

### Negative / trade-offs

- `fastify-type-provider-zod` is a third-party package on a critical path. Its compilers are thin, so
  they can be replaced with Zod's own JSON Schema output if it is abandoned.
- The client package carries a second TypeScript version until `openapi-typescript` supports 7.
- Module boundaries depend on review rather than a framework.
- Two test runners exist.

### Security and privacy

Strict requests, response filtering and log allowlists reduce accidental disclosure. They do not
replace the authorization rules in [ADR-0004](0004-tenant-isolation-and-api-routing.md).

### Data and compatibility

Changes to `openapi.json` are visible in review. Incompatible changes need a new API version.

### Operations and recovery

Without a collector, metrics can be seen only in tests or through a local console exporter.

### Cost

No paid service. All chosen packages are MIT or Apache-2.0 licensed.

## Validation plan

- Startup fails on missing or invalid configuration, without printing secret values.
- Errors never contain stack traces, SQL, file paths or tokens.
- A test captures logs from requests carrying known secrets and fails if any appear.
- An in-memory exporter confirms request duration, pool metrics and trace propagation.
- `make check` fails on a stale OpenAPI file.
- OpenTelemetry has **not** been prototyped. Published versions disagree on peer ranges:
  `sdk-trace-node` 2.12.0 needs API below 1.10, while `sdk-metrics` 3.2.0 needs 1.10 or later. Task 02
  must select a compatible set before adding instrumentation.

Revisit the framework if module boundaries erode or a second Node.js service needs shared structure.
