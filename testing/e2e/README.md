# e2e

End-to-end tests across the whole local stack: the console's production build, the control API,
Keycloak, PostgreSQL and Redis. Nothing is stubbed.

_Status: the Milestone 1 journey exists. Later milestones add theirs here._

Run `make test-e2e` from the repository root. It needs `make infra-up migrate keycloak-bootstrap`,
free ports 3000 and 8080, and the Playwright browsers
(`corepack pnpm --filter @continuityos/console exec playwright install`). It builds the console, then
starts the API and the console itself; it never reuses servers that are already running.

| Test | Covers |
|---|---|
| `tests/journey.spec.ts` | `alice` creates an organization and invites `bob`, who accepts while signed out. `alice` registers `sample-commerce` with a `sandbox` environment and a service. `bob`, an engineer, can see it but the API refuses his change. `carol`, an outsider, is refused by the pages and the API |

Runs in Chromium and Firefox. WebKit cannot sign in over plain HTTP; see the console README. Each run
creates a new organization with a unique name, so runs do not interfere with each other or with
`make seed`.
