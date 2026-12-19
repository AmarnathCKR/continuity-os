import {
  DecryptionError,
  randomToken,
  type SessionCipher,
  sha256,
} from "./crypto.ts";

/** The Redis operations the console needs. All of them reject when Redis is unreachable. */
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  /** `NX`: only if absent. `XX`: only if present, keeping its expiry. Returns whether it was set. */
  set(
    key: string,
    value: string,
    options: { ttlMs: number; only?: "NX" } | { only: "XX" },
  ): Promise<boolean>;
  /** Reads and deletes in one step, so a value can be used once. */
  getDel(key: string): Promise<string | null>;
  /** Sets the expiry; returns false when the key does not exist. */
  expire(key: string, ttlMs: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Deletes the key only if it still holds `value`. */
  delIfEquals(key: string, value: string): Promise<void>;
  /**
   * In one step: replaces the value of `key`, keeping its expiry, only while `lockKey` holds `owner`.
   * `missing` if `key` does not exist, `unlocked` if the lock is gone or held by someone else.
   */
  setIfLocked(
    key: string,
    value: string,
    lockKey: string,
    owner: string,
  ): Promise<"set" | "missing" | "unlocked">;
}

/** Everything held for a signed-in browser. Never sent to it. */
export interface Session {
  readonly subject: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly accessToken: string;
  /** Milliseconds since the epoch. */
  readonly accessTokenExpiresAt: number;
  readonly refreshToken: string;
  readonly idToken: string;
  readonly csrfToken: string;
  readonly createdAt: number;
}

/** What the sign-in callback needs to finish what /auth/login started. */
export interface LoginRecord {
  readonly nonce: string;
  readonly codeVerifier: string;
  /** A local path, already checked. */
  readonly returnTo: string;
  /**
   * The SHA-256 of the session this browser had when sign-in started, so the callback can end it.
   * The callback itself may not receive the session cookie: it is `SameSite=Strict`, and the return
   * from an identity provider on another site does not carry it.
   */
  readonly previousSession: string | null;
  /**
   * An invitation token to accept once signed in (ADR-0005, invitation links). It is kept here, in
   * the encrypted record, so that it never reaches browser storage or an address.
   */
  readonly invitation: string | null;
}

export type SessionLookup =
  | { readonly status: "active"; readonly session: Session }
  | { readonly status: "none" }
  /** Expired, undecryptable or deleted: the browser's cookie should be cleared. */
  | { readonly status: "ended" };

const LOGIN_TTL_MS = 10 * 60_000;
/** The form of an invitation token: 256 random bits in base64url, as the API issues them. */
export const INVITATION_TOKEN = /^[\w-]{43}$/;

/**
 * Sessions and sign-in attempts in Redis (ADR-0005). Keys are hashes of the browser's secrets, so
 * Redis contents cannot be used as cookies, and values are encrypted and bound to their keys.
 *
 * The idle limit is the key's expiry, extended on use without rewriting the value. Only a refresh
 * rewrites a session, and only while holding the refresh lock, so a request that merely reads can
 * never put back a refresh token that Keycloak has already replaced.
 */
export class SessionStore {
  readonly #kv: KeyValueStore;
  readonly #cipher: SessionCipher;
  readonly #prefix: string;
  readonly #idleMs: number;
  readonly #absoluteMs: number;
  readonly #refreshLockMs: number;

  constructor(
    kv: KeyValueStore,
    cipher: SessionCipher,
    options: {
      prefix: string;
      idleMinutes: number;
      absoluteHours: number;
      /** How long a refresh may hold its lock. It must outlast the slowest refresh. */
      refreshLockMs?: number;
    },
  ) {
    this.#kv = kv;
    this.#cipher = cipher;
    this.#prefix = options.prefix;
    this.#idleMs = options.idleMinutes * 60_000;
    this.#absoluteMs = options.absoluteHours * 3_600_000;
    this.#refreshLockMs = options.refreshLockMs ?? 10_000;
  }

  /** The longest a session cookie needs to live. */
  get absoluteLimitSeconds(): number {
    return this.#absoluteMs / 1000;
  }

  sessionKey(sessionId: string): string {
    return `${this.#prefix}session:${sha256(sessionId)}`;
  }

  /** Creates a session under a new random ID, which is the only thing the browser receives. */
  async create(session: Omit<Session, "csrfToken" | "createdAt">): Promise<{
    sessionId: string;
    session: Session;
  }> {
    const sessionId = randomToken();
    const full: Session = {
      ...session,
      csrfToken: randomToken(),
      createdAt: Date.now(),
    };
    const key = this.sessionKey(sessionId);
    await this.#kv.set(key, this.#cipher.encrypt(JSON.stringify(full), key), {
      ttlMs: this.#idleMs,
      only: "NX",
    });
    return { sessionId, session: full };
  }

  /** Finds an active session and extends its idle limit. */
  async find(sessionId: string): Promise<SessionLookup> {
    const lookup = await this.#read(sessionId);
    if (lookup.status !== "active") return lookup;
    const remaining = lookup.session.createdAt + this.#absoluteMs - Date.now();
    await this.#kv.expire(
      this.sessionKey(sessionId),
      Math.min(this.#idleMs, remaining),
    );
    return lookup;
  }

  /** Reads a session without extending it. Used while waiting for another request's refresh. */
  peek(sessionId: string): Promise<SessionLookup> {
    return this.#read(sessionId);
  }

  /**
   * Replaces the tokens of an existing session, but only while `owner` still holds its refresh lock:
   * a refresh that outlived its lock cannot overwrite the result of the one that took it over.
   * `missing` if the session no longer exists, for example after sign-out; it is not recreated.
   */
  async replace(
    sessionId: string,
    session: Session,
    owner: string,
  ): Promise<"set" | "missing" | "unlocked"> {
    const key = this.sessionKey(sessionId);
    return this.#kv.setIfLocked(
      key,
      this.#cipher.encrypt(JSON.stringify(session), key),
      this.#lockKey(sessionId),
      owner,
    );
  }

  async delete(sessionId: string): Promise<void> {
    await this.#kv.del(this.sessionKey(sessionId));
  }

  /** Returns a lock owner token, or null if another request is refreshing this session. */
  async lockRefresh(sessionId: string): Promise<string | null> {
    const owner = randomToken();
    const locked = await this.#kv.set(this.#lockKey(sessionId), owner, {
      ttlMs: this.#refreshLockMs,
      only: "NX",
    });
    return locked ? owner : null;
  }

  async unlockRefresh(sessionId: string, owner: string): Promise<void> {
    await this.#kv.delIfEquals(this.#lockKey(sessionId), owner);
  }

  /**
   * Records a sign-in attempt for 10 minutes. Returns the `state` for the authorization request and a
   * secret for the login cookie, which ties the attempt to this browser.
   */
  async startLogin(
    record: Omit<LoginRecord, "previousSession">,
    previousSessionId?: string,
  ): Promise<{ state: string; browserSecret: string }> {
    const state = randomToken();
    const browserSecret = randomToken();
    const key = this.#loginKey(state);
    const value = JSON.stringify({
      ...record,
      previousSession: previousSessionId ? sha256(previousSessionId) : null,
      browser: sha256(browserSecret),
    });
    await this.#kv.set(key, this.#cipher.encrypt(value, key), {
      ttlMs: LOGIN_TTL_MS,
      only: "NX",
    });
    return { state, browserSecret };
  }

  /**
   * Uses up a sign-in attempt. Returns null if it is unknown, expired, already used or started in
   * another browser. The record is deleted in every case, so a `state` never works twice.
   */
  async finishLogin(
    state: string,
    browserSecret: string,
  ): Promise<LoginRecord | null> {
    const key = this.#loginKey(state);
    const stored = await this.#kv.getDel(key);
    if (stored === null) return null;
    let parsed: LoginRecord & { browser: string };
    try {
      parsed = JSON.parse(this.#cipher.decrypt(stored, key));
    } catch (error) {
      if (error instanceof DecryptionError) return null;
      throw error;
    }
    if (parsed.browser !== sha256(browserSecret)) return null;
    return {
      nonce: parsed.nonce,
      codeVerifier: parsed.codeVerifier,
      returnTo: parsed.returnTo,
      previousSession:
        typeof parsed.previousSession === "string" &&
        /^[\w-]{43}$/.test(parsed.previousSession)
          ? parsed.previousSession
          : null,
      invitation:
        typeof parsed.invitation === "string" &&
        INVITATION_TOKEN.test(parsed.invitation)
          ? parsed.invitation
          : null,
    };
  }

  /** Ends a session known only by the hash in a login record. */
  async deletePrevious(previousSession: string): Promise<void> {
    await this.#kv.del(`${this.#prefix}session:${previousSession}`);
  }

  async #read(sessionId: string): Promise<SessionLookup> {
    const key = this.sessionKey(sessionId);
    const stored = await this.#kv.get(key);
    if (stored === null) return { status: "ended" };
    let session: Session;
    try {
      session = JSON.parse(this.#cipher.decrypt(stored, key));
    } catch (error) {
      if (!(error instanceof DecryptionError)) throw error;
      // Tampered, or encrypted with a key that is no longer configured.
      await this.#kv.del(key);
      return { status: "ended" };
    }
    if (Date.now() - session.createdAt >= this.#absoluteMs) {
      await this.#kv.del(key);
      return { status: "ended" };
    }
    return { status: "active", session };
  }

  #lockKey(sessionId: string): string {
    return `${this.#prefix}refresh-lock:${sha256(sessionId)}`;
  }

  #loginKey(state: string): string {
    return `${this.#prefix}login:${sha256(state)}`;
  }
}
