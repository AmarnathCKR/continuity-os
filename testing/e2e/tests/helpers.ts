import { type Browser, expect, type Page } from "@playwright/test";
import { readRootEnv } from "../../../scripts/root-env.ts";

const { DEV_USER_PASSWORD = "" } = readRootEnv(["DEV_USER_PASSWORD"]);
const CONSOLE = "http://localhost:3000";

/** Fills in Keycloak's own sign-in form. */
export async function keycloak(page: Page, username: string) {
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(DEV_USER_PASSWORD);
  await page.locator("#password").press("Enter");
}

/** A browser of its own for one user, signed in on the home page. */
export async function signedIn(
  browser: Browser,
  username: string,
): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in" }).click();
  await keycloak(page, username);
  await expect(
    page.getByRole("heading", { name: "Your organizations" }),
  ).toBeVisible();
  return page;
}

/** A change sent straight to the console's API, as a script in the user's browser could. */
export async function apiChange(page: Page, path: string, body: unknown) {
  const session = (await (await page.request.get("/auth/session")).json()) as {
    csrfToken: string;
  };
  return page.request.post(path, {
    headers: {
      origin: CONSOLE,
      "x-csrf-token": session.csrfToken,
      "idempotency-key": crypto.randomUUID(),
    },
    data: body,
  });
}

export const idIn = (url: string, segment: string) =>
  new RegExp(`/${segment}/([0-9a-f-]{36})`).exec(url)?.[1] ?? "";

/** The page's alerts, without Next.js's empty route announcer. */
export const alerts = (page: Page) =>
  page.locator('[role="alert"]:not(#__next-route-announcer__)');
