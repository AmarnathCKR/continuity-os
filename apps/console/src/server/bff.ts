import { setTimeout as delay } from "node:timers/promises";
import * as oidc from "openid-client";
import { forwardToApi, isAllowed, readLimited } from "./api-proxy.ts";
import { randomToken, safeEqual } from "./crypto.ts";
import {
  clearCookie,
  cookie,
  errorResponse,
  json,
  LOGIN_COOKIE,
  localPath,
  page,
  readCookie,
  redirect,
  SESSION_COOKIE,
} from "./http.ts";
import {
  type IdentityProvider,
  ProviderUnavailable,
  RefreshRejected,
} from "./oidc.ts";
import {
  INVITATION_TOKEN,
  type Session,
  type SessionStore,
} from "./sessions.ts";

/** Refresh when the access token has less than this left. */
const REFRESH_MARGIN_MS = 30_000;
/** How long a request waits for another request's refresh before giving up with 503. */
const REFRESH_WAIT_MS = 3_000;
const LOGIN_COOKIE_SECONDS = 600;
/** Where invitation links open, and where the outcome of accepting one is shown. */
const INVITATION_PAGE = "/invitations/accept";
/** A form with one 43-character token needs far less. */
const INVITATION_FORM_BYTES = 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BffOptions {
  readonly consoleUrl: string;
  readonly redirectUri: string;
  readonly apiBaseUrl: string;
  readonly timeoutMs: number;
}

/** Something the server could not do: Redis or the identity provider is unavailable. */
class Unavailable extends Error {
  override name = "Unavailable";
}

/** The session cannot be used; the cookie is cleared. */
class SignedOut extends Error {
  override name = "SignedOut";
}

type Log = (
  event: string,
  fields?: Record<string, string | number | boolean>,
) => void;

/**
 * The console server as a backend for frontend (ADR-0005). The browser holds an opaque session
 * cookie; tokens stay here. Every handler takes a standard Request, so it can be tested without
 * Next.js.
 */
export class Bff {
  readonly #sessions: SessionStore;
  readonly #provider: IdentityProvider;
  readonly #options: BffOptions;
  readonly #origin: string;
  readonly #log: Log;

  constructor(
    sessions: SessionStore,
    provider: IdentityProvider,
    options: BffOptions,
    log: Log = () => {},
  ) {
    this.#sessions = sessions;
    this.#provider = provider;
    this.#options = options;
    this.#origin = new URL(options.consoleUrl).origin;
    this.#log = log;
  }

  /** GET /auth/login?returnTo=/path: starts sign-in with the identity provider. */
  async login(request: Request): Promise<Response> {
    const returnTo = localPath(
      new URL(request.url).searchParams.get("returnTo"),
      this.#origin,
    );
    return this.#startSignIn(request, returnTo, null);
  }

  /**
   * POST /auth/invitation: signs in to accept an invitation (ADR-0005, invitation links). The page
   * takes the token from the address's fragment and posts it here in a form. The token is kept in
   * the encrypted login record and used once sign-in completes; it never goes into an address.
   */
  async invitation(request: Request): Promise<Response> {
    const refuse = (status: number, reason: string, message: string) => {
      this.#log("invitation_refused", { reason });
      return page(status, { title: "Invitation not opened", message });
    };
    if (!this.#sameOrigin(request))
      return refuse(
        403,
        "origin",
        "The invitation was not sent from ContinuityOS. Open the invitation link again.",
      );
    const type = request.headers.get("content-type") ?? "";
    const body =
      type.split(";")[0]?.trim() === "application/x-www-form-urlencoded"
        ? await readLimited(request.body, INVITATION_FORM_BYTES)
        : "too-large";
    const token =
      body === "too-large"
        ? null
        : new URLSearchParams(new TextDecoder().decode(body)).get("token");
    if (!token || !INVITATION_TOKEN.test(token))
      return refuse(
        400,
        "malformed",
        "This invitation link is incomplete. Copy the whole link and open it again.",
      );
    // A page rather than a redirect: Chromium applies the form page's `form-action 'self'` to every
    // redirect after a form post, and would refuse the one to the identity provider.
    return this.#startSignIn(request, INVITATION_PAGE, token, "page");
  }

  async #startSignIn(
    request: Request,
    returnTo: string,
    invitation: string | null,
    via: "redirect" | "page" = "redirect",
  ): Promise<Response> {
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const nonce = randomToken();
    try {
      const { state, browserSecret } = await this.#sessions.startLogin(
        { nonce, codeVerifier, returnTo, invitation },
        readCookie(request, SESSION_COOKIE),
      );
      const location = await this.#provider.authorizationUrl({
        state,
        nonce,
        codeChallenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
      });
      const loginCookie = cookie(
        LOGIN_COOKIE,
        browserSecret,
        LOGIN_COOKIE_SECONDS,
      );
      if (via === "page")
        return page(200, {
          title: "Signing in",
          message: "Continuing to sign-in…",
          next: location.href,
          cookies: [loginCookie],
        });
      return redirect(location.href, [loginCookie]);
    } catch (error) {
      this.#log("sign_in_unavailable", { reason: reasonOf(error) });
      return unavailablePage();
    }
  }

  /** GET /auth/callback: finishes sign-in and starts a new session. */
  async callback(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const state = url.searchParams.get("state");
    const browserSecret = readCookie(request, LOGIN_COOKIE);
    const refuse = (reason: string) => {
      this.#log("sign_in_refused", { reason });
      return page(400, {
        title: "Sign-in failed",
        message: "Sign-in could not be completed. Please try again.",
        cookies: [clearCookie(LOGIN_COOKIE)],
      });
    };
    if (!state || !browserSecret)
      return refuse(state ? "no_login_cookie" : "no_state");

    try {
      const login = await this.#sessions.finishLogin(state, browserSecret);
      if (!login) return refuse("unknown_state");

      // Rebuilt from configuration, so the Host header cannot change the redirect URI.
      const callbackUrl = new URL(this.#options.redirectUri);
      callbackUrl.search = url.search;
      let result: Awaited<ReturnType<IdentityProvider["exchangeCode"]>>;
      try {
        result = await this.#provider.exchangeCode(callbackUrl, {
          state,
          nonce: login.nonce,
          codeVerifier: login.codeVerifier,
        });
      } catch (error) {
        if (error instanceof ProviderUnavailable) throw error;
        return refuse("token_validation");
      }

      // A new ID at every sign-in. Any earlier session in this browser ends, whether its cookie came
      // with this request or only with the one that started sign-in.
      const previous = readCookie(request, SESSION_COOKIE);
      if (previous) await this.#sessions.delete(previous);
      if (login.previousSession)
        await this.#sessions.deletePrevious(login.previousSession);
      const { sessionId } = await this.#sessions.create({
        ...result.identity,
        accessToken: result.tokens.accessToken,
        accessTokenExpiresAt: result.tokens.accessTokenExpiresAt,
        refreshToken: result.tokens.refreshToken,
        idToken: result.tokens.idToken ?? "",
      });
      this.#log("signed_in");
      const next = login.invitation
        ? await this.#acceptInvitation(
            login.invitation,
            result.tokens.accessToken,
          )
        : login.returnTo;
      return page(200, {
        title: "Signed in",
        message: "Signed in. Continuing to ContinuityOS…",
        next,
        cookies: [
          cookie(
            SESSION_COOKIE,
            sessionId,
            this.#sessions.absoluteLimitSeconds,
          ),
          clearCookie(LOGIN_COOKIE),
        ],
      });
    } catch (error) {
      this.#log("sign_in_unavailable", { reason: reasonOf(error) });
      return unavailablePage();
    }
  }

  /**
   * Accepts an invitation for the user who has just signed in, and returns the page to open: the
   * organization, or the invitation page with an outcome. Never the token.
   */
  async #acceptInvitation(token: string, accessToken: string): Promise<string> {
    const response = await forwardToApi(
      new Request(`${this.#origin}/api/v1/invitations/accept`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }),
      {
        path: "/invitations/accept",
        baseUrl: this.#options.apiBaseUrl,
        accessToken,
        timeoutMs: this.#options.timeoutMs,
      },
    );
    if (response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        id?: unknown;
      };
      this.#log("invitation_accepted");
      // `joined` makes the page say which organization the user has just joined.
      return typeof body.id === "string" && UUID.test(body.id)
        ? `/organizations/${body.id.toLowerCase()}?joined=1`
        : "/";
    }
    if (response.status >= 400 && response.status < 500) {
      this.#log("invitation_refused", { status: response.status });
      return `${INVITATION_PAGE}?outcome=invalid`;
    }
    this.#log("invitation_unavailable", { status: response.status });
    return `${INVITATION_PAGE}?outcome=unavailable`;
  }

  /** GET /auth/session: who is signed in, and the CSRF token for changes. Never a token. */
  async session(request: Request): Promise<Response> {
    try {
      const found = await this.#find(request);
      if (!found) return json({ signedIn: false });
      const { session } = found;
      return json({
        signedIn: true,
        user: { name: session.name, email: session.email },
        csrfToken: session.csrfToken,
      });
    } catch (error) {
      if (error instanceof SignedOut)
        return json(
          { signedIn: false },
          { cookies: [clearCookie(SESSION_COOKIE)] },
        );
      return this.#failure(error);
    }
  }

  /** POST /auth/logout: ends the session here and at the identity provider. */
  async logout(request: Request): Promise<Response> {
    if (!this.#sameOrigin(request)) return forbidden();
    const sessionId = readCookie(request, SESSION_COOKIE);
    const home = `${this.#origin}/`;
    if (!sessionId)
      return json(
        { redirectTo: home },
        { cookies: [clearCookie(SESSION_COOKIE)] },
      );

    let session: Session;
    try {
      const lookup = await this.#sessions.peek(sessionId);
      if (lookup.status !== "active")
        return json(
          { redirectTo: home },
          { cookies: [clearCookie(SESSION_COOKIE)] },
        );
      session = lookup.session;
      if (!this.#csrfMatches(request, session)) return forbidden();
      await this.#sessions.delete(sessionId);
    } catch (error) {
      this.#log("sign_out_incomplete", { reason: reasonOf(error) });
      return errorResponse(
        503,
        "SIGN_OUT_INCOMPLETE",
        "You are signed out of this browser, but the server could not confirm that your session ended.",
        { "set-cookie": clearCookie(SESSION_COOKIE) },
      );
    }

    // The local session is already gone; a provider failure does not restore it.
    let redirectTo = home;
    try {
      await this.#provider.revoke(session.refreshToken);
      redirectTo = (await this.#provider.endSessionUrl(session.idToken, home))
        .href;
    } catch (error) {
      this.#log("provider_sign_out_failed", { reason: reasonOf(error) });
    }
    this.#log("signed_out");
    return json({ redirectTo }, { cookies: [clearCookie(SESSION_COOKIE)] });
  }

  /** /api/v1/...: an allowed control API call, made with the session's access token. */
  async proxy(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/^\/api\/v1(?=\/)/, "");
    if (!isAllowed(request.method, path))
      return errorResponse(
        404,
        "NOT_FOUND",
        "The requested resource was not found.",
      );
    const changes = request.method !== "GET";
    if (changes && !this.#sameOrigin(request)) return forbidden();
    try {
      const found = await this.#find(request);
      if (!found)
        return errorResponse(401, "UNAUTHENTICATED", "Sign in to continue.", {
          "set-cookie": clearCookie(SESSION_COOKIE),
        });
      if (changes && !this.#csrfMatches(request, found.session))
        return forbidden();
      const accessToken = await this.#accessToken(
        found.sessionId,
        found.session,
      );
      return await forwardToApi(request, {
        path,
        baseUrl: this.#options.apiBaseUrl,
        accessToken,
        timeoutMs: this.#options.timeoutMs,
      });
    } catch (error) {
      return this.#failure(error);
    }
  }

  /** The session named by the cookie, or null. Throws Unavailable when Redis cannot answer. */
  async #find(
    request: Request,
  ): Promise<{ sessionId: string; session: Session } | null> {
    const sessionId = readCookie(request, SESSION_COOKIE);
    if (!sessionId) return null;
    const lookup = await store(() => this.#sessions.find(sessionId));
    if (lookup.status === "active")
      return { sessionId, session: lookup.session };
    if (lookup.status === "ended") throw new SignedOut("Session ended");
    return null;
  }

  /**
   * A current access token. Only one request refreshes a session at a time; the others wait for its
   * result and fail with 503 rather than use the old refresh token, which Keycloak would treat as
   * reuse and answer by ending the session (ADR-0005).
   */
  async #accessToken(sessionId: string, session: Session): Promise<string> {
    if (session.accessTokenExpiresAt - Date.now() > REFRESH_MARGIN_MS)
      return session.accessToken;

    const owner = await store(() => this.#sessions.lockRefresh(sessionId));
    if (owner === null) return this.#awaitRefresh(sessionId, session);

    try {
      // Another request may have refreshed between our read and the lock.
      const current = await store(() => this.#sessions.peek(sessionId));
      if (current.status !== "active") throw new SignedOut("Session ended");
      if (current.session.accessTokenExpiresAt - Date.now() > REFRESH_MARGIN_MS)
        return current.session.accessToken;
      return await this.#refresh(sessionId, current.session, owner);
    } finally {
      await this.#sessions.unlockRefresh(sessionId, owner).catch(() => {});
    }
  }

  async #refresh(
    sessionId: string,
    session: Session,
    owner: string,
  ): Promise<string> {
    let tokens: Awaited<ReturnType<IdentityProvider["refresh"]>>;
    try {
      tokens = await this.#provider.refresh(session.refreshToken);
    } catch (error) {
      if (error instanceof RefreshRejected) {
        await store(() => this.#sessions.delete(sessionId));
        this.#log("refresh_rejected");
        throw new SignedOut("Refresh rejected", { cause: error });
      }
      // The provider is down: the current token stays usable until it expires.
      if (session.accessTokenExpiresAt > Date.now()) return session.accessToken;
      throw new Unavailable("Identity provider unavailable", { cause: error });
    }
    const updated: Session = {
      ...session,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      refreshToken: tokens.refreshToken,
      idToken: tokens.idToken ?? session.idToken,
    };
    // A crash before this line forces a new sign-in: Keycloak has already replaced the refresh token.
    const saved = await store(() =>
      this.#sessions.replace(sessionId, updated, owner),
    );
    if (saved === "missing") throw new SignedOut("Session ended");
    if (saved === "unlocked") {
      // The refresh outlived its lock, and another request may be refreshing. Its result stands.
      this.#log("refresh_lock_lost");
      throw new Unavailable("Refresh lock lost");
    }
    this.#log("refreshed");
    return updated.accessToken;
  }

  async #awaitRefresh(sessionId: string, seen: Session): Promise<string> {
    const deadline = Date.now() + REFRESH_WAIT_MS;
    while (Date.now() < deadline) {
      await delay(100);
      const current = await store(() => this.#sessions.peek(sessionId));
      if (current.status !== "active") throw new SignedOut("Session ended");
      if (current.session.accessToken !== seen.accessToken)
        return current.session.accessToken;
    }
    if (seen.accessTokenExpiresAt > Date.now()) return seen.accessToken;
    throw new Unavailable("Timed out waiting for a refresh");
  }

  /** The Origin header must be exactly the console's. A missing one is refused. */
  #sameOrigin(request: Request): boolean {
    return request.headers.get("origin") === this.#origin;
  }

  #csrfMatches(request: Request, session: Session): boolean {
    const supplied = request.headers.get("x-csrf-token");
    return supplied !== null && safeEqual(supplied, session.csrfToken);
  }

  #failure(error: unknown): Response {
    if (error instanceof SignedOut)
      return errorResponse(401, "UNAUTHENTICATED", "Sign in to continue.", {
        "set-cookie": clearCookie(SESSION_COOKIE),
      });
    if (error instanceof Unavailable) {
      this.#log("unavailable", { reason: reasonOf(error) });
      return errorResponse(
        503,
        "SERVICE_UNAVAILABLE",
        "The service is temporarily unavailable.",
      );
    }
    throw error;
  }
}

/** Runs a session store call; a failure means Redis is unavailable. */
async function store<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new Unavailable("Session store unavailable", { cause: error });
  }
}

const forbidden = () =>
  errorResponse(
    403,
    "CSRF_CHECK_FAILED",
    "The request did not come from the console.",
  );

const unavailablePage = () =>
  page(503, {
    title: "Sign-in unavailable",
    message: "Sign-in is temporarily unavailable. Please try again shortly.",
  });

/** The kind of failure, for logs. Never a message, which could contain a token or URL. */
function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? `:${error.cause.name}` : "";
    return `${error.name}${cause}`;
  }
  return "unknown";
}
