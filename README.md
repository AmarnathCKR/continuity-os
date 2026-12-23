# ContinuityOS

ContinuityOS checks whether critical business workflows stay correct when software fails, and
verifies that recovery restored a valid business state.

Monitoring can tell you an API is up. ContinuityOS asks whether the customer was charged twice
after the payment provider timed out. Teams describe those rules as versioned **continuity
contracts**, which are evaluated against real application events and controlled failure
experiments.

> **Status: Milestone 1, control plane, complete.** Users sign in through Keycloak, create
> organizations, invite members by single-use link and register projects, systems, environments and
> services. Organizations are kept apart by the database itself, every change is checked against the
> member's role and audited, and the console keeps sign-in tokens on its server. Event ingestion
> (Milestone 2) is [planned](docs/planning/milestone-2-event-ingestion.md).

## Quick start

You need Git, Node.js 24+ (with Corepack), Make, and a container runtime with Docker Compose.

```bash
make setup      # install dependencies, create .env with random local secrets, enable git hooks
make doctor     # check required tools
make infra-up   # start PostgreSQL, Redis and Keycloak
make migrate    # create the database tables
make keycloak-bootstrap   # create the local test users
make check      # hygiene, policy, lint, type, unit and API document checks
```

Then run the API and the console, each in its own terminal, and add demo data:

```bash
make api        # the control API on http://127.0.0.1:8080
make console    # the web console on http://localhost:3000; use Chrome or Firefox
make seed       # Acme Retail: alice owns it, bob joined as an engineer, sample-commerce is registered
make gateway    # the ingestion gateway on http://127.0.0.1:8090
make simulate   # sample checkouts, sent through a proxy that loses some answers
make events-up  # Kafka, for the event stream; about 330 MB of memory
make relay      # publishes stored events to Kafka
make worker     # builds correlation summaries from the stream; make dlq-replay retries what it gave up
```

Open <http://localhost:3000> and sign in as `alice`, `bob` or `carol`. They share
`DEV_USER_PASSWORD` from `.env`. carol is not a member of Acme Retail and cannot see it. Safari cannot
sign in over plain HTTP; see the [console README](apps/console/README.md#browser-support-for-local-development).

Already have an older local setup? Run `make setup db-bootstrap migrate keycloak-bootstrap` once. It
keeps your data.

## Tests

| Command | What it checks | Needs |
|---|---|---|
| `make check` | Hygiene, policy, lint, types, unit tests, stale `openapi.json` or API client. CI runs it | Nothing running |
| `make test-integration` | The API against PostgreSQL: every route with every role, cross-tenant access and races | `make infra-up` |
| `make test-events` | The relay and the event worker against the real Kafka: crashes, outages and bad messages | `make infra-up` and `make events-up` |
| `make test-keycloak` | Tokens and sign-in against the real Keycloak | `make keycloak-bootstrap` |
| `make test-console` | Console sessions, refresh and outages against Redis and Keycloak | `make keycloak-bootstrap` |
| `make test-browser` | Console pages, and sign-in in Chromium, Firefox and WebKit | Port 3000 free |
| `make test-e2e` | The Milestone 1 journey across the whole stack in Chromium and Firefox: sign-in, organization, invitation, registry, and an outsider refused | Ports 3000 and 8080 free, `make migrate` |

The browser tests start their own servers, so stop `make api` and `make console` first. Run
`corepack pnpm --filter @continuityos/console exec playwright install` once to download the browsers.

| Service | Address | Notes |
|---|---|---|
| Web console | <http://localhost:3000> | Holds sign-in tokens; the browser gets only a session cookie |
| Control API | <http://127.0.0.1:8080/api/v1> | Reached by the console, not by the browser |
| PostgreSQL | `localhost:5432` | Services connect as `continuityos_app`, never as the superuser |
| Redis | `localhost:6379` | Console sessions and sign-in attempts, encrypted; not persisted |
| Keycloak | <http://localhost:8081> | Realm `continuityos`; admin login is in `.env` |

All ports bind to loopback. Run `make help` for every command.

## Layout

| Path | Contents |
|---|---|
| `apps/` | Web console and the sample commerce workload |
| `services/` | Control API, ingestion, evaluation, recovery, optional AI |
| `agents/` | SDK and agent that emit events |
| `packages/` | Shared schemas, types, UI and API client |
| `infrastructure/` | Compose stack; Kubernetes and Helm later; Azure is design-only |
| `observability/`, `testing/` | Telemetry configuration and cross-service test suites |
| `docs/` | Specification, architecture, ADRs, security, operations |

Each directory that is still empty has a README saying what belongs there and which milestone
adds it.

## Development workflow

`main` changes only through pull requests from short-lived branches. The local git hooks refuse
commits and pushes to `main`. See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[GitHub governance guide](docs/GITHUB_GOVERNANCE.md).

Claude Code reads [CLAUDE.md](CLAUDE.md), plus the rules, skills and cloud-command guard in
`.claude/`. See the [playbook](docs/CLAUDE_CODE_PLAYBOOK.md) and the
[governance pack guide](docs/GOVERNANCE_PACK.md).

## Zero-cost policy

Everything runs locally with no paid cloud, API or AI service. No Azure resource may be created.
`make policy` enforces the parts that can be checked in code. See
[ADR-0002](docs/adr/0002-zero-cost-and-no-azure-deployment.md).

## Documentation

- [Product and engineering specification](PROJECT_SPEC.md)
- [Architecture overview](docs/architecture/system-overview.md)
- [Roadmap and spec issues to resolve](docs/planning/roadmap.md)
- [Architecture decisions](docs/adr/README.md)
- [Threat model](docs/security/threat-model.md)
- [Local stack troubleshooting](docs/runbooks/local-stack.md)
- [Contributing](CONTRIBUTING.md) and [security policy](SECURITY.md)
