# ContinuityOS

ContinuityOS checks whether critical business workflows stay correct when software fails, and
verifies that recovery restored a valid business state.

Monitoring can tell you an API is up. ContinuityOS asks whether the customer was charged twice
after the payment provider timed out. Teams describe those rules as versioned **continuity
contracts**, which are evaluated against real application events and controlled failure
experiments.

> **Status: Milestone 1, control plane, in progress.** The control API verifies sign-in tokens, keeps
> organizations apart in the database, and manages organizations with role permissions and audit
> records, members and invitations, and registers projects, systems, environments and services. The
> web console signs users in, keeps their tokens on its server, and has pages to set up organizations
> and register projects, systems, environments and services, and to manage members and invitations.

## Quick start

You need Git, Node.js 24+ (with Corepack), Make, and a container runtime with Docker Compose.

```bash
make setup      # install dependencies, create .env with random local secrets, enable git hooks
make doctor     # check required tools
make infra-up   # start PostgreSQL, Redis and Keycloak
make migrate    # create the database tables
make keycloak-bootstrap   # create the local test users
make check      # hygiene, policy, lint, type, unit and API document checks
make api        # run the control API on http://127.0.0.1:8080
make console    # run the web console on http://localhost:3000 (Chrome or Firefox)
```

Run `make test-integration` for the database tests and `make test-console` for the sign-in tests. Already have an older local setup? Run
`make setup db-bootstrap migrate keycloak-bootstrap` once. It keeps your data.

The local test users are `alice`, `bob` and `carol`. They share `DEV_USER_PASSWORD` from `.env`.

| Service | Address | Notes |
|---|---|---|
| PostgreSQL | `localhost:5432` | Services connect as `continuityos_app`, never as the superuser |
| Redis | `localhost:6379` | Cache only; not persisted |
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
