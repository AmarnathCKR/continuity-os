# e2e

End-to-end tests across the whole local stack: the console's production build, the control API, the ingestion
gateway, the relay, the event worker, Keycloak, PostgreSQL, Redis and Kafka. Nothing is stubbed.

_Status: the journeys of Milestones 1 and 2 exist. Later milestones add theirs here._

Run `make test-e2e` from the repository root. It needs:

- `make infra-up db-bootstrap keycloak-bootstrap events-up`;
- free ports 3000, 8080 and 8090;
- the Playwright browsers (`corepack pnpm --filter @continuityos/console exec playwright install`).

It builds the console, then starts every service itself; it never reuses servers that are already running.

| Test | Covers |
|---|---|
| `tests/journey.spec.ts` | `alice` creates an organization and invites `bob`, who accepts while signed out. `alice` registers `sample-commerce` with a `sandbox` environment and a service. `bob`, an engineer, can see it but the API refuses his change. `carol`, an outsider, is refused by the pages and the API |
| `tests/events.spec.ts` | `alice` creates an agent credential in the console, and the sample shop sends ten checkouts with it through a proxy that loses answers. The explorer shows each event once, and each checkout's timeline in order. `bob`, a viewer, gets 403 and `carol` 404. Once `alice` revokes the credential, the gateway answers 401 |

Runs in Chromium and Firefox. WebKit cannot sign in over plain HTTP; see the console README.

**Separate from your data:** `scripts/run.ts` gives each run a new, migrated database and new Kafka topics, and removes
them afterwards. Your own database, topics and consumer group are not touched. Keycloak and Redis are shared.
