# console

Next.js web console and its server, which acts as the backend for frontend (BFF): the browser holds
only a session cookie, and the server keeps the tokens. Design:
[ADR-0005](../../docs/adr/0005-authentication-and-browser-sessions.md).

_Status: sign-in, sessions, sign-out and the API proxy exist. Pages cover organization setup and
switching, projects, systems, environments and services, members, invitations, invitation links, agent
credentials, events and correlations.
Archiving and editing registry entries are not offered yet._

## Commands

Run from the repository root. Each needs `make infra-up` and `make keycloak-bootstrap` first.

| Command | Purpose |
|---|---|
| `make console` | Run on <http://localhost:3000> and reload on changes. Needs `make api` and `make migrate` for the pages |
| `make test-console` | Sign-in, refresh, sign-out and outage tests against the local Redis and Keycloak |
| `make test-browser` | Build, then sign in and out in Chromium, Firefox and WebKit, and check the pages in Chromium against a stand-in API. Run `pnpm --filter @continuityos/console exec playwright install` once first |
| `make check` | Includes the console's type checks and unit tests |

## Layout

| File | Purpose |
|---|---|
| `src/server/bff.ts` | Sign-in, session, sign-out and proxy handlers; single-flight refresh |
| `src/server/sessions.ts` | Sessions in Redis: idle limit as the key's expiry, writes only under the refresh lock |
| `src/server/crypto.ts` | AES-256-GCM bound to the Redis key; the previous key is accepted after a rotation |
| `src/server/oidc.ts` | Keycloak through `openid-client`: PKCE, state, nonce and ID-token checks |
| `src/server/api-proxy.ts` | Allowlist of API operations, header filtering, time and size limits |
| `src/server/http.ts` | Cookies, responses and the local-path check for destinations |
| `src/server/config.ts` | Every setting the server may receive |
| `src/server/redis.ts`, `runtime.ts` | Redis connection and the server's single BFF instance |
| `src/proxy.ts` | Content security policy with a nonce for each page |
| `src/app/auth/*`, `src/app/api/v1/[...path]` | Next.js routes; each only calls the BFF. `POST /auth/invitation` signs in to accept an invitation |
| `src/app/page.tsx`, `src/app/organizations/**` | Page routes; each renders a view |
| `src/app/providers.tsx` | TanStack Query client; ends the session on a 401 and forgets all cached data |
| `src/client/api.ts` | Calls the API through the BFF by `operationId`; adds the CSRF token and idempotency key |
| `src/client/query-keys.ts` | Every cache key. Organization data starts with `["organizations", id]` |
| `src/client/organizations.ts` | Cancels and removes an organization's cached data when the user leaves it |
| `src/client/session.tsx` | `RequireSession`, the signed-in user, the CSRF token and sign-out |
| `src/client/idempotency.ts`, `paging.ts`, `registry.ts`, `route.ts` | Idempotency keys, cursor paging, role and kind lists, address parameters |
| `src/views/` | One component per page, plus the header and organization shell |
| `src/views/members.tsx` | Members, roles, disabling, invitations and the invitation link shown once |
| `src/views/agent-credentials.tsx` | Agent credentials: the token shown once, and revoking |
| `src/views/events.tsx`, `event.tsx`, `correlations.tsx` | The event list with its filters, one event with its data, correlations and a correlation's timeline |
| `src/views/places.tsx` | Names of systems, environments and services, and the environment menu |
| `src/client/exact-json.ts` | JSON for reading: exact numbers, hidden characters escaped |
| `src/components/producer-text.tsx` | Text that an event's producer chose |
| `src/components/paged-list.tsx` | The states of a paged list |
| `src/components/one-time-value.tsx` | A secret shown once: an invitation link or an agent token |
| `src/views/accept-invitation.tsx`, `src/client/invitation-link.ts` | Opens invitation links; takes the token out of the address |
| `src/client/roles.ts` | Which member changes a role is offered, and the notice on identical roles |
| `src/components/` | Page states, form fields, badges, layout pieces and the confirmation dialog |
| `scripts/next.ts` | Starts Next.js with only the declared settings and telemetry off |
| `integration/` | Tests against the real Redis and Keycloak |
| `e2e/sign-in.spec.ts` | Browser tests of the real sign-in |
| `e2e/pages.spec.ts`, `e2e/members.spec.ts`, `e2e/agent-credentials.spec.ts`, `e2e/events.spec.ts`, `e2e/fake-api.ts` | Page tests against a stand-in API typed from the OpenAPI document |

## Rules for new code

- **Tokens:** never send a token, the session ID or a server setting to the browser. Pages get user
  data from same-origin requests, not from server rendering. The browser test searches storage, page
  source, bundles and URLs for tokens.
- **Changes:** every request that changes something needs the exact `Origin` and the `X-CSRF-Token`
  header from `GET /auth/session`. `GET` must never change state.
- **New API routes:** add them to `ALLOWED_OPERATIONS` in `api-proxy.ts`. A test fails while that list
  and `docs/api/openapi.json` differ.
- **Settings:** add them to `config.ts` and `.env.example`. `scripts/next.ts` passes on only declared
  settings. Never use a `NEXT_PUBLIC_` setting.
- **Logs:** event names and known fields only. Never tokens, cookies, URLs or error messages.
- **Session writes:** only a refresh rewrites a session, through `SessionStore.replace` with its lock
  owner. Redis refuses the write once that lock has expired or passed to another request.
- **Organization data:** build every cache key with `keys` in `query-keys.ts`, so it starts with the
  organization ID. `LeaveOrganizationOnNavigation` cancels and removes an organization's data when
  the address leaves it, whether by the switcher, a link or the back button. Navigate with Next.js's
  `Link` or router, never a plain `<a>` inside the console.
- **Creations:** take the key from `useIdempotencyKey`. Reset it after success and whenever the input
  changes; keep it for a retry of the same input.
- **Changes:** `callApi`'s types require the CSRF token for every method but GET, and an
  idempotency key wherever the OpenAPI document declares the header. A refused CSRF check fetches the
  session again, so the next try uses the current token.
- **Roles:** `canWriteRegistry` only decides what the console offers. The API decides what is
  allowed, and every page also handles 403.
- **Pages:** each list and detail shows loading, empty, error (with the request ID and a retry),
  permission-denied and not-found states. Use native controls (`<select>`, `<details>`, `<dialog>`),
  which already work by keyboard; add a primitives library only for a widget they cannot provide.
- **Invitation tokens:** only in the URL fragment, in memory, or in a form body to
  `POST /auth/invitation`. Never in an address, browser storage or a log. `/invitations/accept` sends
  `Referrer-Policy: same-origin`: under `no-referrer` browsers send `Origin: null` with a form post,
  which the exact Origin check refuses.
- **Agent tokens:** show them with `OneTimeValue`, from a mutation with `gcTime: 0` that is reset on "Done". Never
  put one in the query cache, browser storage, an address or a log. Ignore edits and further submissions
  while the request runs, from the click on: they would replace the only answer that has the secret.
- **Events are untrusted:** show anything a producer chose with `ProducerText`, and `data` with `showJson`. Never
  as HTML or a link, even if it looks like an address. Read an event with `exactNumbers`, and turn its `data` into
  text before caching it.
- **Response size:** the console server passes on at most 1 MiB, and 5 MiB for one event. A new operation with
  larger answers needs its own limit in `api-proxy.ts`.
- **Changes that are hard to undo:** disabling a member, revoking an invitation and revoking an agent
  credential go through `ConfirmDialog`, which states the effect. If `outcomeUnknown` is true for a failed
  revocation, say that the token may still work.
- **API calls:** go through `callApi` with an `operationId`. Never write an API path by hand.
- **Failures:** if Redis or Keycloak cannot answer, deny with 503. Never treat a request as signed in.

## Browser support for local development

| Browser | Local sign-in |
|---|---|
| Chrome, Edge (Chromium) | Works |
| Firefox | Works |
| Safari (WebKit) | Fails safely: it refuses `__Host-` cookies on `http://localhost`. Needs HTTPS |

The cookies keep the `__Host-Http-` prefix everywhere, as ADR-0005 requires; there is no weaker mode
for development. Use Chrome or Firefox locally.

## Known limitations

- A change of user in another tab is noticed by name and email, because `/auth/session` returns no
  user ID. Two accounts with the same name and email would not be told apart.
- After the last page of a list loads, the "Load more" button disappears and keyboard focus returns
  to the page.

- Starting sign-in is not rate-limited. Each `GET /auth/login` or `POST /auth/invitation` stores a
  10-minute record in Redis, so a request loop could fill memory and, under an eviction policy, end
  real sessions. The server listens only on loopback for now; add a limit before it is reachable from
  other machines.
- The invitation page cannot name the organization before the invitee accepts, because the API has
  no preview of an invitation. The organization page says which one they joined afterwards. A
  token-bound preview needs an API change and is a follow-up.
- Open the console at `CONSOLE_URL` only. Invitation links are built from the address in use, and the
  console server's exact Origin check refuses one built under another host name, such as
  `127.0.0.1`.

Playwright is pinned to 1.66.0, because pnpm's release-age check rejected 1.66.1 when this was
written. Do not add a `minimumReleaseAgeExclude` entry to get around it.
