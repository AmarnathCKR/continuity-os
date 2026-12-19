# ADR-0005: Authentication and browser sessions

- Status: Accepted
- Date: 2026-12-17
- Decision owners: Repository owner
- Related issue/PR: Milestone 1, [task 01](../planning/milestone-1-control-plane.md)

## Context

Users sign in through Keycloak, and the console calls the control API for them. Repository rules
forbid tokens in browser storage, URLs and bundles.

[RFC 10017](https://www.rfc-editor.org/rfc/rfc10017) (August 2026) describes the Backend-for-Frontend
(BFF) pattern, in which a server holds the tokens and the browser holds only a session cookie.
Section 6.1.3 says that the BFF **must be a confidential client**, must set `Secure` and `HttpOnly`,
and should use `SameSite=Strict` and a `__Host-Http-` cookie prefix.

The following was tested on 2026-12-17:

| Check | Result |
|---|---|
| Committed realm | The console is a **public** client. PKCE S256 is enforced: missing and `plain` challenges are rejected |
| Token claims | Audience, subject, email and `email_verified` are present. The realm has no users |
| Realm import with the client secret from an environment variable | Works; no secret in Git |
| Refresh-token rotation with no reuse | Works. Reusing an old token **also ends the new session** |
| `__Host-Http-` cookie with `Secure` on `http://localhost` | Stored and returned by Chrome. Firefox and Safari were not tested |

Cookies and `SameSite` ignore ports. Every local service on `localhost`, including Keycloak, counts as
the same site, so `SameSite` alone does not protect local development.

## Decision drivers

- Tokens never reach browser code.
- Sessions can be ended on the server.
- Failures deny access; they never bypass authentication.
- Keycloak stays replaceable by another OIDC provider.

## Considered options

- **BFF with sessions in Redis (chosen).** Small opaque cookie, server-side sign-out, and Redis already
  runs locally. The console now depends on Redis.
- **BFF with tokens in an encrypted cookie.** No session store, but tokens can exceed cookie size
  limits and a stolen cookie cannot be revoked.
- **BFF with sessions in PostgreSQL.** Durable, but adds a second owner and high-churn rows to the
  tenant database. A lost session only requires signing in again.
- **Tokens held by browser code.** No BFF, but injected scripts could steal tokens.
- **BFF as a public client.** No secret to manage, but it contradicts the RFC.

## Decision

The Next.js server is the BFF. It uses `openid-client` for OIDC, and the API verifies tokens with `jose`.

### Keycloak client

- Change `continuityos-console` to a confidential client. Its secret comes from `.env`.
- Keep PKCE S256 required. Password, implicit and service-account grants stay disabled.
- Enable refresh-token rotation with no reuse.

### Sign-in

1. Create random `state`, `nonce` and PKCE verifier values. Store them in Redis for 10 minutes, bound to
   the browser by a short-lived login cookie.
2. Redirect to Keycloak.
3. On return, consume `state` atomically so it works once. Check the login cookie and issuer.
4. Exchange the code, then validate the ID token's signature, issuer, audience, expiry and nonce.
5. Delete any earlier session and create a **new session ID**.
6. Return a small same-origin page that opens the destination, which must be a local path.

Step 6 exists because a `SameSite=Strict` cookie is not sent on a redirect that began on another site.
For the same reason, server-rendered pages contain no user or tenant data. They load it through
same-origin requests.

### Session

| Item | Rule |
|---|---|
| Identifier | 256 random bits, with no meaning |
| Redis key | SHA-256 of the identifier, so Redis contents cannot be used as cookies |
| Stored value | Tokens, CSRF token and times, encrypted with AES-256-GCM and bound to the Redis key |
| Encryption key | From `.env`, with a version so that it can be rotated |
| Idle limit | 30 minutes, matching the realm |
| Absolute limit | 10 hours, matching the realm |

| Cookie | Attributes |
|---|---|
| `__Host-Http-continuityos_session` | `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain` |
| `__Host-Http-continuityos_login` | Same, but `SameSite=Lax` and 10 minutes, because it must survive the return from Keycloak |

There is no weaker cookie mode for local development.

### Refresh

Only one request may refresh a session at a time, using a Redis lock. Others wait briefly for the new
token, then fail with 503 rather than trying the old one. If Keycloak rejects the refresh, the session
is deleted. A crash between rotation and saving forces a new sign-in.

### Cross-site request forgery

Every state-changing request, including sign-out, must have:

1. an `Origin` that exactly matches the console (a missing one is rejected); and
2. an `X-CSRF-Token` header matching the session's token.

The BFF sends no CORS headers. `GET` requests never change state.

### API proxy

- The upstream address is fixed in configuration. Paths and methods are allowlisted.
- Browser-supplied `Authorization`, forwarding and trace headers are removed. Cookies are not forwarded.
- Body size and time limits apply. Responses are marked `no-store`.
- Pages set a content security policy and forbid framing. The BFF keeps tokens from injected scripts but
  cannot stop such scripts from sending requests as the user.

### Access-token checks in the API

- Signature against Keycloak's published keys, with `RS256` as the only allowed algorithm.
- Exact issuer, audience `continuityos-api`, authorized party `continuityos-console`, and expiry with at
  most 30 seconds of clock tolerance.
- The key URL comes from configuration, never from the token. An unknown key ID triggers a rate-limited
  key refresh, which supports rotation.
- Identity comes only from verified claims. Users are identified by issuer and subject, never by email.
  Concurrent first requests create one user.
- Keycloak roles are ignored. Permissions come from memberships, as defined in
  [ADR-0004](0004-tenant-isolation-and-api-routing.md).

### Invitation links

The page reads the token from the URL fragment, removes it from the address bar at once and posts it
to the BFF. If sign-in is needed, the BFF keeps it encrypted in the login record. It is never placed in
browser storage.

Implementation notes (task 11b, 2026-12-19):

- A signed-in user accepts through the API proxy, with the usual Origin and CSRF checks. A signed-out
  user's page posts the token in a form to `POST /auth/invitation`, which checks the exact Origin.
  After sign-in, the BFF accepts it with the new access token and opens the organization.
- `/invitations/accept` sends `Referrer-Policy: same-origin` instead of `no-referrer`. Under
  `no-referrer`, browsers send `Origin: null` with a form post, which the Origin check refuses. The
  fragment is never part of a referrer, and nothing on that page leaves the origin.
- `POST /auth/invitation` answers with the script-free continuation page rather than a redirect.
  Chromium applies the form page's `form-action 'self'` to redirects after a form post, and would
  refuse the one to the identity provider.

### Sign-out

Delete the Redis session, clear the cookie, ask Keycloak to revoke the refresh token, then redirect to
Keycloak's sign-out page. A Keycloak failure does not restore the local session.

### Failure behavior

| Failure | Behavior |
|---|---|
| Redis unavailable | 503. No request is treated as signed in |
| Redis unavailable during sign-out | Clear the cookie and report that sign-out may be incomplete |
| Redis evicts a session | Sign in again |
| Keycloak unavailable | Existing sessions work until their access token expires, at most 5 minutes |
| Signing keys unavailable and not cached | 503, never an unverified token |
| Decryption fails | Delete the session and sign in again |

## Consequences

### Positive

- Browser code never holds a token.
- Sign-out and session expiry are enforced on the server.
- The API needs no browser-facing CORS policy.

### Negative / trade-offs

- All console traffic passes through the Next.js server.
- Redis becomes required for the console, and its eviction policy can end sessions early.
- Concurrent refresh is the most delicate code in the milestone.
- Server-rendered pages cannot include user data.

### Security and privacy

- Disabling a user in Keycloak takes effect at the next refresh, at most 5 minutes later. Disabling a
  membership applies to the next request.
- Local HTTP traffic is readable on the machine itself. Any shared environment requires HTTPS.
- Local Redis has no password and binds to loopback. Encryption prevents reading or forging sessions,
  but not deleting them.

### Data and compatibility

No stored data changes. `NEXT_PUBLIC_API_BASE_URL` is replaced by a server-only setting.

### Operations and recovery

Keycloak imports the realm only once, so existing local realms will not pick up these changes. Task 04
must provide a repeatable update command or document the reset.

### Cost

Keycloak and Redis already run locally. No new service.

## Validation plan

- State: missing, reused and from another browser. Nonce: wrong. Destination: external URL.
- The session ID changes at sign-in, and the old one stops working.
- CSRF: missing, wrong and cross-origin values, including from another `localhost` port.
- Parallel requests with an expired token cause exactly one refresh.
- Redis stopped: every protected request is denied.
- Tokens: expired, wrong issuer, audience or authorized party, unsigned, wrong algorithm, unknown key, and
  valid after key rotation. An ID token is rejected.
- A browser test finds no token in storage, page source, bundles or URLs.
- Changing an email in Keycloak must clear its verified status before it can match an invitation.
- Check the cookies in Firefox and Safari, and document which browsers support local development.

Revisit when a second browser client, back-channel sign-out or a production identity provider is needed.
