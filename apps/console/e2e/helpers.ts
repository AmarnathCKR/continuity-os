import type { Locator, Page } from "@playwright/test";

/** Presses Tab until the target has focus, as a keyboard user would. */
export async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 40; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error("The element cannot be reached with the Tab key");
}

/** The page's alerts, without Next.js's empty route announcer. */
export const alerts = (page: Page) =>
  page.locator('[role="alert"]:not(#__next-route-announcer__)');

/** Opens a collapsed form section by its title. */
export const openSection = (page: Page, title: string) =>
  page.locator("summary", { hasText: title }).click();
