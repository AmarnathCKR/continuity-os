import { randomUUID } from "node:crypto";

export const SESSION_COOKIE = "__Host-Http-continuityos_session";
export const LOGIN_COOKIE = "__Host-Http-continuityos_login";

/**
 * Both cookies are `Secure`, `HttpOnly`, host-only and on `/` (ADR-0005). The session cookie is
 * `SameSite=Strict`. The login cookie is `Lax`, because it must come back on the redirect from the
 * identity provider. There is no weaker mode for local development.
 */
export function cookie(
  name: typeof SESSION_COOKIE | typeof LOGIN_COOKIE,
  value: string,
  maxAgeSeconds: number,
): string {
  const sameSite = name === SESSION_COOKIE ? "Strict" : "Lax";
  return `${name}=${value}; Path=/; Max-Age=${maxAgeSeconds}; Secure; HttpOnly; SameSite=${sameSite}`;
}

export const clearCookie = (
  name: typeof SESSION_COOKIE | typeof LOGIN_COOKIE,
) => cookie(name, "", 0);

/** Reads one cookie. Values are base64url, so anything else is ignored. */
export function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    const value = rest.join("=");
    if (key === name && /^[\w-]{1,100}$/.test(value)) return value;
  }
  return undefined;
}

/**
 * Accepts only a path on this origin, so that sign-in cannot send the browser elsewhere. Anything
 * else, including `//host`, `/\host`, `/.//host` and absolute URLs, becomes `/`.
 */
export function localPath(value: string | null, origin: string): string {
  if (
    !value ||
    value.length > 2_000 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    /\p{Cc}/u.test(value)
  )
    return "/";
  const url = new URL(value, origin);
  // Check the result as well: removing dot segments can turn `/.//host` into `//host`.
  return url.origin === origin && !url.pathname.startsWith("//")
    ? `${url.pathname}${url.search}`
    : "/";
}

const NO_STORE = { "cache-control": "no-store" };

/** Errors use the control API's envelope, so the console handles both alike. */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers: HeadersInit = {},
): Response {
  const response = Response.json(
    { error: { code, message, requestId: randomUUID() } },
    { status, headers: NO_STORE },
  );
  for (const [key, value] of new Headers(headers))
    response.headers.append(key, value);
  return response;
}

export const json = (
  body: unknown,
  init: { status?: number; cookies?: string[] } = {},
) => {
  const response = Response.json(body, {
    status: init.status ?? 200,
    headers: NO_STORE,
  });
  for (const value of init.cookies ?? [])
    response.headers.append("set-cookie", value);
  return response;
};

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * A minimal page with no scripts. With `next`, it opens that local path: a `SameSite=Strict` cookie
 * set on the redirect from the identity provider is sent only on a navigation that starts here.
 */
export function page(
  status: number,
  options: {
    title: string;
    message: string;
    next?: string;
    cookies?: string[];
  },
): Response {
  const target = options.next === undefined ? "" : escapeHtml(options.next);
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(options.title)}</title>${
    target ? `<meta http-equiv="refresh" content="0;url=${target}">` : ""
  }</head>
<body><p>${escapeHtml(options.message)}</p>${
    target
      ? `<p><a href="${target}">Continue</a></p>`
      : `<p><a href="/">Back to ContinuityOS</a></p>`
  }</body></html>`;
  const response = new Response(html, {
    status,
    headers: {
      ...NO_STORE,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    },
  });
  for (const value of options.cookies ?? [])
    response.headers.append("set-cookie", value);
  return response;
}

export function redirect(location: string, cookies: string[] = []): Response {
  const response = new Response(null, {
    status: 302,
    headers: { ...NO_STORE, location, "referrer-policy": "no-referrer" },
  });
  for (const value of cookies) response.headers.append("set-cookie", value);
  return response;
}
