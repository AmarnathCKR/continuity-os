import { expect, type Locator, type Page, test } from "@playwright/test";
import { CSRF_TOKEN, error, FakeApi } from "./fake-api.ts";

/**
 * Console pages against a stand-in API (fake-api.ts). The real sign-in is covered by
 * sign-in.spec.ts and the real API by task 12's end-to-end test. Pages behave the same in every
 * engine, so these run in Chromium only.
 */
test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Page behaviour; one engine is enough");
});

let api: FakeApi;
test.beforeEach(async ({ page }) => {
  api = new FakeApi();
  await api.install(page);
});

/** Presses Tab until the target has focus, as a keyboard user would. */
async function tabTo(page: Page, target: Locator) {
  for (let step = 0; step < 40; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement))
      return;
    await page.keyboard.press("Tab");
  }
  throw new Error("The element cannot be reached with the Tab key");
}

/** The page's alerts, without Next.js's empty route announcer. */
const alerts = (page: Page) =>
  page.locator('[role="alert"]:not(#__next-route-announcer__)');

/** Opens a collapsed form section by its title. */
const openSection = (page: Page, title: string) =>
  page.locator("summary", { hasText: title }).click();

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("a new user creates an organization with the keyboard alone", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByText("You are not a member of any organization yet"),
  ).toBeVisible();

  await tabTo(page, page.getByRole("link", { name: "Create organization" }));
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Create an organization" }),
  ).toBeVisible();
  await tabTo(page, page.getByLabel("Name"));
  await page.keyboard.type("Acme Retail");
  await expect(page.getByLabel("Slug")).toHaveValue("acme-retail");
  await page.keyboard.press("Enter");

  await expect(
    page.getByRole("heading", { name: "Projects", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("No projects yet.")).toBeVisible();
  const [create] = api.callsTo("createOrganization");
  expect(create?.body).toEqual({ name: "Acme Retail", slug: "acme-retail" });
  expect(create?.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
  expect(create?.headers["idempotency-key"]).toMatch(UUID);
  expect(page.url()).toMatch(/\/organizations\/[0-9a-f-]{36}$/);
});

test("retrying a failed creation sends the same idempotency key; an edited or new one gets a new key", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  await page.goto(`/organizations/${organization.id}`);
  await openSection(page, "Create a project");
  await page.getByLabel("Name").fill("Checkout");

  // The request fails before an answer arrives, as if the connection dropped.
  api.override("createProject", "abort");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(alerts(page)).toContainText("The console could not be reached");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByText("Project Checkout created.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Checkout" })).toBeVisible();

  await page.getByLabel("Name").fill("Payments");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByText("Project Payments created.")).toBeVisible();

  // A failed attempt followed by an edit is a different change, so it must not reuse the key.
  await page.getByLabel("Name").fill("Billing");
  api.override("createProject", "abort");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(alerts(page)).toContainText("The console could not be reached");
  await page.getByLabel("Name").fill("Billing EU");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByText("Project Billing EU created.")).toBeVisible();

  const keys = api
    .callsTo("createProject")
    .map((call) => call.headers["idempotency-key"]);
  expect(keys).toHaveLength(5);
  expect(keys[0]).toMatch(UUID);
  expect(keys[1]).toBe(keys[0]);
  expect(new Set(keys).size).toBe(4);
  expect(keys[4]).not.toBe(keys[3]);
});

test("registers a system, an environment and a service", async ({ page }) => {
  const organization = api.addOrganization("Acme");
  const project = api.addProject(organization.id, "Commerce");
  await page.goto(`/organizations/${organization.id}/projects/${project.id}`);

  await openSection(page, "Register a system");
  await page.getByLabel("Name").fill("Sample Commerce");
  await page.getByLabel("Owner").fill("team-payments");
  await page.getByLabel("Tags").fill("tier-1, team:payments");
  await page.getByRole("button", { name: "Register system" }).click();
  await page.getByRole("link", { name: "Sample Commerce" }).click();

  await expect(
    page.getByRole("heading", { name: "Sample Commerce" }),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }),
  ).toContainText("Acme/Commerce/Sample Commerce");
  await openSection(page, "Register an environment");
  const kinds = await page
    .getByLabel("Kind")
    .locator("option")
    .allTextContents();
  expect(kinds).toEqual(["sandbox", "development", "test", "staging"]);
  await page.getByLabel("Name").first().fill("sandbox");
  await page.getByLabel("Kind").selectOption("sandbox");
  await page.getByRole("button", { name: "Register environment" }).click();
  await expect(page.getByText("Environment sandbox registered.")).toBeVisible();

  await openSection(page, "Register a service");
  const serviceForm = page.locator("form").filter({ hasText: "Runs in" });
  await serviceForm.getByLabel("Name").fill("checkout-api");
  await serviceForm.getByRole("checkbox", { name: /sandbox/ }).check();
  await serviceForm.getByRole("button", { name: "Register service" }).click();
  await expect(
    page.getByText("Service checkout-api registered."),
  ).toBeVisible();

  const services = page
    .getByRole("heading", { name: "Services", exact: true })
    .locator("..");
  const item = services.getByRole("listitem");
  await expect(item).toContainText("checkout-api");
  await expect(item).toContainText("sandbox");
  const [service] = api.callsTo("createService");
  expect(service?.body).toMatchObject({
    name: "checkout-api",
    environmentIds: [api.environments[0]?.id],
  });
  expect(api.callsTo("createSystem")[0]?.body).toMatchObject({
    tags: ["tier-1", "team:payments"],
    owner: "team-payments",
  });
});

test("a slow list shows loading, a failure can be retried, and field errors appear beside their field", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  api.override("listProjects", "hold");
  await page.goto(`/organizations/${organization.id}`);
  await expect(page.getByRole("status")).toHaveText("Loading projects…");
  await api.release();
  await expect(page.getByText("No projects yet.")).toBeVisible();

  // A server error is retried twice before the page gives up and offers a retry.
  for (let attempt = 0; attempt < 3; attempt += 1)
    api.override(
      "listProjects",
      error(
        500,
        "INTERNAL_ERROR",
        "The server could not complete the request.",
      ),
    );
  await page.reload();
  const alert = alerts(page);
  await expect(alert).toContainText(
    "The server could not complete the request.",
    { timeout: 15_000 },
  );
  await expect(alert).toContainText("Reference: ");
  expect(
    api.callsTo("listProjects").filter((call) => call.path.organizationId),
  ).toHaveLength(4);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("No projects yet.")).toBeVisible();

  await openSection(page, "Create a project");
  await page.getByLabel("Name").fill("Checkout");
  api.override(
    "createProject",
    error(409, "SLUG_TAKEN", "Another project already uses this slug."),
  );
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByLabel("Slug")).toHaveAttribute("aria-invalid", "true");
  await expect(
    page.getByText("Another project already uses this slug."),
  ).toBeVisible();
});

test("roles without registry access see why, and readers are not offered changes", async ({
  page,
}) => {
  const auditor = api.addOrganization("Audited", "auditor");
  api.override(
    "listProjects",
    error(403, "FORBIDDEN", "You do not have permission."),
  );
  await page.goto(`/organizations/${auditor.id}`);
  await expect(alerts(page)).toContainText(
    "You do not have permission to see the projects of this organization.",
  );
  await expect(
    page.locator("summary", { hasText: "Create a project" }),
  ).toHaveCount(0);

  const viewer = api.addOrganization("Viewed", "viewer");
  api.addProject(viewer.id, "Checkout");
  await page.goto(`/organizations/${viewer.id}`);
  await expect(page.getByRole("link", { name: "Checkout" })).toBeVisible();
  await expect(
    page.locator("summary", { hasText: "Create a project" }),
  ).toHaveCount(0);
});

test("a system of another organization is not found", async ({ page }) => {
  const mine = api.addOrganization("Mine");
  const theirs = api.addOrganization("Theirs");
  const project = api.addProject(theirs.id, "Secret");
  const system = api.addSystem(theirs.id, project.id, "Hidden");
  await page.goto(`/organizations/${mine.id}/systems/${system.id}`);
  await expect(alerts(page)).toContainText("This system was not found.");
  await expect(page.getByText("Hidden")).toHaveCount(0);

  await page.goto(`/organizations/${mine.id}/systems/not-an-id`);
  await expect(alerts(page)).toContainText("This system was not found.");
});

/** Chooses an organization in the header and confirms with the Switch button. */
async function switchTo(page: Page, name: string) {
  await page.getByLabel("Organization").selectOption({ label: name });
  await page.getByRole("button", { name: "Switch" }).click();
}

test("switching organization never shows the old one's data and drops it from the cache", async ({
  page,
}) => {
  const a = api.addOrganization("Alpha");
  const b = api.addOrganization("Beta");
  api.addProject(a.id, "Alpha project");
  api.addProject(b.id, "Beta project");

  const failed: string[] = [];
  page.on("requestfailed", (request) => failed.push(request.url()));

  await page.goto(`/organizations/${a.id}`);
  await expect(page.getByRole("link", { name: "Alpha project" })).toBeVisible();
  // Open a page of Alpha whose systems never arrive, then switch while waiting for them.
  api.override("listSystems", "hold", a.id);
  await page.getByRole("link", { name: "Alpha project" }).click();
  await expect(page.getByText("Loading systems…")).toBeVisible();

  // While Beta's projects load, nothing of Alpha's may be shown in their place.
  api.override("listProjects", "hold", b.id);
  await switchTo(page, "Beta");
  await expect(page.getByText("Loading projects…")).toBeVisible();
  await expect(page.getByText("Alpha project")).toHaveCount(0);
  // The request still waiting for Alpha's systems was cancelled.
  await expect
    .poll(() =>
      failed.some((url) => url.includes(`/organizations/${a.id}/systems`)),
    )
    .toBe(true);
  await api.release();
  await expect(page.getByRole("link", { name: "Beta project" })).toBeVisible();

  // Alpha's data was removed, so going back fetches it again rather than showing a copy.
  const alphaLists = () =>
    api
      .callsTo("listProjects")
      .filter((call) => call.path.organizationId === a.id).length;
  const before = alphaLists();
  api.override("listProjects", "hold", a.id);
  await switchTo(page, "Alpha");
  await expect(page.getByText("Loading projects…")).toBeVisible();
  await api.release();
  await expect(page.getByRole("link", { name: "Alpha project" })).toBeVisible();
  expect(alphaLists()).toBe(before + 1);
});

test("the switcher waits for the Switch button, so arrow keys do not jump between organizations", async ({
  page,
}) => {
  const a = api.addOrganization("Alpha");
  api.addOrganization("Beta");
  api.addOrganization("Gamma");
  await page.goto(`/organizations/${a.id}`);
  const switcher = page.getByLabel("Organization");
  await tabTo(page, switcher);
  // A change event alone, which is what an arrow key on a closed select sends on Windows and
  // Linux, must not navigate. (On macOS an arrow key opens the list instead.)
  await switcher.selectOption({ label: "Gamma" });
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(new RegExp(`/organizations/${a.id}$`));
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  const gamma = api.organizations.find((item) => item.name === "Gamma");
  await expect(page).toHaveURL(new RegExp(`/organizations/${gamma?.id}$`));
});

test("a change refused because the session was replaced succeeds on the next try", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  await page.goto(`/organizations/${organization.id}`);
  await openSection(page, "Create a project");
  await page.getByLabel("Name").fill("Checkout");

  // Signing in again elsewhere replaced the session and its CSRF token.
  api.csrfToken = "a-newer-csrf-token";
  // The refusal makes the page fetch the session again, with its new token.
  const refreshed = page.waitForResponse((response) =>
    response.url().endsWith("/auth/session"),
  );
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(alerts(page)).toContainText("Your session changed");
  await refreshed;
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByText("Project Checkout created.")).toBeVisible();
  const sent = api
    .callsTo("createProject")
    .map((call) => call.headers["x-csrf-token"]);
  expect(sent).toEqual([CSRF_TOKEN, "a-newer-csrf-token"]);
});

test("validation errors from the API appear beside their field", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  await page.goto(`/organizations/${organization.id}`);
  await openSection(page, "Create a project");
  await page.getByLabel("Name").fill("Checkout");
  api.override(
    "createProject",
    error(400, "VALIDATION_FAILED", "The request is invalid.", [
      { path: "body.description", code: "maxLength" },
      { path: "body", code: "additionalProperties" },
    ]),
  );
  await page.getByRole("button", { name: "Create project" }).click();
  const description = page.getByLabel("Description");
  await expect(description).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("This is too long.")).toBeVisible();
  // Typing again clears the old error.
  await description.fill("Shorter");
  await expect(description).not.toHaveAttribute("aria-invalid", "true");
});

test("an organization the user does not belong to is not found", async ({
  page,
}) => {
  api.addOrganization("Mine");
  await page.goto("/organizations/0193d5f0-0000-7abc-8def-0000000000ff");
  await expect(alerts(page)).toContainText("This organization was not found.");
});

test("a read that cannot reach the console says so and can be retried", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  api.addProject(organization.id, "Checkout");
  for (let attempt = 0; attempt < 3; attempt += 1)
    api.override("listProjects", "abort");
  await page.goto(`/organizations/${organization.id}`);
  await expect(alerts(page)).toContainText("The console could not be reached", {
    timeout: 15_000,
  });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("link", { name: "Checkout" })).toBeVisible();
});

test("when the session ends during a change or a read, the page offers sign-in instead of data", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  const project = api.addProject(organization.id, "Checkout");
  await page.goto(`/organizations/${organization.id}`);
  await expect(page.getByRole("link", { name: "Checkout" })).toBeVisible();

  api.signedIn = false;
  await openSection(page, "Create a project");
  await page.getByLabel("Name").fill("Payments");
  await page.getByRole("button", { name: "Create project" }).click();

  const signIn = page.getByRole("link", { name: "Sign in" });
  await expect(signIn).toBeVisible();
  await expect(page.getByText("Checkout")).toHaveCount(0);
  expect(await signIn.getAttribute("href")).toBe(
    `/auth/login?returnTo=${encodeURIComponent(`/organizations/${organization.id}`)}`,
  );

  // A read refused the same way leads to the same place.
  api.signedIn = true;
  await page.goto(`/organizations/${organization.id}/projects/${project.id}`);
  await expect(page.getByRole("heading", { name: "Checkout" })).toBeVisible();
  api.signedIn = false;
  await page.getByRole("link", { name: "Acme" }).click();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
});
