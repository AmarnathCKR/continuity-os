# console

Next.js web console and its server, which acts as the backend for frontend (BFF): the browser holds
only a session cookie, and the server keeps the tokens. Design:
[ADR-0005](../../docs/adr/0005-authentication-and-browser-sessions.md).

_Status: sign-in, sessions, sign-out and the API proxy exist. The home page only shows who is signed
in. Organization, member and registry pages arrive in task 11._

## Commands

Run from the repository root. Each needs `make infra-up` and `make keycloak-bootstrap` first.

| Command | Purpose |
|---|---|
| `make console` | Run on <http://localhost:3000> and reload on changes. Needs `make api` for API calls |
| `make test-console` | Sign-in, refresh, sign-out and outage tests against the local Redis and Keycloak |
| `make test-browser` | Build, then sign in and out in Chromium, Firefox and WebKit. Run `pnpm --filter @continuityos/console exec playwright install` once first |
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
| `src/app/auth/*`, `src/app/api/v1/[...path]` | Next.js routes; each only calls the BFF |
| `scripts/next.ts` | Starts Next.js with only the declared settings and telemetry off |
| `integration/` | Tests against the real Redis and Keycloak |
| `e2e/` | Browser tests |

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

- Starting sign-in is not rate-limited. Each `GET /auth/login` stores a 10-minute record in Redis,
  so a request loop could fill memory and, under an eviction policy, end real sessions. The server
  listens only on loopback for now; add a limit before it is reachable from other machines.

Playwright is pinned to 1.66.0, because pnpm's release-age check rejected 1.66.1 when this was
written. Do not add a `minimumReleaseAgeExclude` entry to get around it.
