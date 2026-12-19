import { describe, expect, test } from "vitest";
import {
  clearCookie,
  cookie,
  LOGIN_COOKIE,
  localPath,
  page,
  readCookie,
  SESSION_COOKIE,
} from "./http.ts";

const ORIGIN = "http://localhost:3000";

describe("cookies", () => {
  test("the session cookie is host-only, Secure, HttpOnly and SameSite=Strict", () => {
    const value = cookie(SESSION_COOKIE, "abc", 36_000);
    expect(value.startsWith("__Host-Http-continuityos_session=abc;")).toBe(
      true,
    );
    for (const attribute of [
      "Path=/",
      "Secure",
      "HttpOnly",
      "SameSite=Strict",
      "Max-Age=36000",
    ])
      expect(value).toContain(attribute);
    expect(value).not.toMatch(/Domain/i);
  });

  test("the login cookie is Lax, so it survives the return from the identity provider", () => {
    const value = cookie(LOGIN_COOKIE, "abc", 600);
    expect(value).toContain("SameSite=Lax");
    expect(value).toContain("Secure");
    expect(value).toContain("HttpOnly");
    expect(clearCookie(LOGIN_COOKIE)).toContain("Max-Age=0");
  });

  test("only well-formed values are read", () => {
    const request = (header: string) =>
      new Request(ORIGIN, { headers: { cookie: header } });
    expect(
      readCookie(request(`other=1; ${SESSION_COOKIE}=abc_-1`), SESSION_COOKIE),
    ).toBe("abc_-1");
    expect(readCookie(request(`${SESSION_COOKIE}=a;b`), SESSION_COOKIE)).toBe(
      "a",
    );
    expect(
      readCookie(request(`${SESSION_COOKIE}=<script>`), SESSION_COOKIE),
    ).toBeUndefined();
    expect(
      readCookie(request(`x${SESSION_COOKIE}=abc`), SESSION_COOKIE),
    ).toBeUndefined();
  });
});

describe("destinations after sign-in", () => {
  test.each([
    ["/", "/"],
    ["/organizations/1?tab=members", "/organizations/1?tab=members"],
    ["/a/../b", "/b"],
  ])("%s stays on the console", (value, expected) => {
    expect(localPath(value, ORIGIN)).toBe(expected);
  });

  test.each([
    null,
    "",
    "https://evil.example/",
    "//evil.example/",
    "/\\evil.example",
    "\\\\evil.example",
    "javascript:alert(1)",
    // Dot segments that the URL parser removes, leaving a protocol-relative path.
    "/.//evil.example",
    "/..//evil.example",
    "/%2e%2e//evil.example",
    "/%2E//evil.example",
    "/a/..//evil.example",
    "/line\nbreak",
    `/${"a".repeat(2_000)}`,
  ])("%j goes to /", (value) => {
    expect(localPath(value, ORIGIN)).toBe("/");
  });
});

test("pages escape their content and allow no scripts", async () => {
  const response = page(200, {
    title: "<t>",
    message: "<script>alert(1)</script>",
    next: '/x"><script>',
  });
  const html = await response.text();
  expect(html).not.toContain("<script>");
  expect(html).toContain('content="0;url=/x&#34;&#62;&#60;script&#62;"');
  expect(response.headers.get("content-security-policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'",
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
});
