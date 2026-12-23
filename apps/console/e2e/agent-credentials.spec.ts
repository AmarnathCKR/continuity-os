import { expect, type Page, test } from "@playwright/test";
import { CSRF_TOKEN, error, FakeApi } from "./fake-api.ts";
import { alerts, openSection, tabTo } from "./helpers.ts";

/** Agent credentials, against the stand-in API. Chromium only. */
test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Page behaviour; one engine is enough");
});

let api: FakeApi;
test.beforeEach(async ({ page }) => {
  api = new FakeApi();
  await api.install(page);
});

const TOKEN = /^cos_agent_[\w-]{43}$/;
const CREATE = "Create an agent credential";

/** An organization with the systems Shop (sandbox, staging) and Bank (sandbox), and services in Shop. */
function registry(role: "owner" | "admin" = "owner") {
  const organization = api.addOrganization("Acme", role);
  const project = api.addProject(organization.id, "Commerce");
  const shop = api.addSystem(organization.id, project.id, "Shop");
  const bank = api.addSystem(organization.id, project.id, "Bank");
  const sandbox = api.addEnvironment(organization.id, shop.id, "sandbox");
  const live = api.addEnvironment(organization.id, shop.id, "live", "staging");
  api.addEnvironment(organization.id, bank.id, "sandbox");
  const checkout = api.addService(organization.id, shop.id, "checkout-api", [
    sandbox.id,
  ]);
  api.addService(organization.id, shop.id, "ledger", [live.id]);
  const url = `/organizations/${organization.id}/agent-credentials`;
  return { organization, project, shop, sandbox, live, checkout, url };
}

const row = (page: Page, name: string) =>
  page.getByRole("listitem").filter({ hasText: name });

/** Everything the browser holds outside the page's own memory, and the page itself. */
const kept = async (page: Page) =>
  (await page.content()) +
  page.url() +
  (await page.evaluate(() =>
    JSON.stringify([
      { ...localStorage },
      { ...sessionStorage },
      document.cookie,
      history.state,
      [...document.querySelectorAll("input")].map((input) => input.value),
    ]),
  ));

test("with the keyboard alone, an owner creates a credential; its token is shown once and then gone", async ({
  page,
}) => {
  const { organization, sandbox, checkout } = registry();
  await page.goto(`/organizations/${organization.id}`);
  const link = page.getByRole("link", { name: "Agent credentials" });
  await tabTo(page, link);
  await page.keyboard.press("Enter");
  await expect(page.getByText("No agent credentials yet.")).toBeVisible();
  await expect(link).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("link", { name: "Projects" }),
  ).not.toHaveAttribute("aria-current", "page");

  await tabTo(page, page.locator("summary", { hasText: CREATE }));
  await page.keyboard.press("Enter");
  await tabTo(page, page.getByLabel("Name"));
  await page.keyboard.type("Checkout producer");
  const environment = page.getByLabel("Environment");
  // Two systems have a sandbox, so each is listed under its system.
  expect(
    await environment
      .locator("optgroup")
      .evaluateAll((groups) =>
        groups.map((group) => [
          group.getAttribute("label"),
          ...[...group.children].map((option) => option.textContent),
        ]),
      ),
  ).toEqual([
    ["Shop", "sandbox", "live (staging)"],
    ["Bank", "sandbox"],
  ]);
  await environment.selectOption(sandbox.id);
  // Only what runs there can be chosen.
  const service = page.getByLabel("Service");
  await expect(service.locator("option")).toHaveText([
    "Any service, or none",
    "checkout-api",
  ]);
  await service.selectOption(checkout.id);
  await tabTo(page, page.getByRole("button", { name: "Create credential" }));
  await page.keyboard.press("Enter");

  const token = page.getByLabel("Agent token");
  await expect(token).toHaveValue(TOKEN);
  await expect(token).toBeFocused();
  await expect(page.getByText("This token is shown only once.")).toBeVisible();
  const shown = await token.inputValue();
  const [create] = api.callsTo("createAgentCredential");
  expect(create?.body).toEqual({
    name: "Checkout producer",
    environmentId: sandbox.id,
    serviceId: checkout.id,
  });
  expect(create?.headers["idempotency-key"]).toBeTruthy();
  expect(create?.headers["x-csrf-token"]).toBe(CSRF_TOKEN);

  await tabTo(page, page.getByRole("button", { name: "Done" }));
  await page.keyboard.press("Enter");
  await expect(token).toHaveCount(0);
  expect((await kept(page)).includes(shown)).toBe(false);
  const created = row(page, "Checkout producer");
  await expect(created).toContainText("active");
  await expect(created).toContainText("Shop / sandbox");
  await expect(created).toContainText("only service checkout-api");
  // The focus stays in the form, not at the top of the page.
  await tabTo(page, page.getByLabel("Name"));
  await expect(page.getByLabel("Name")).toHaveValue("");
});

test("the token is gone after leaving the page and coming back", async ({
  page,
}) => {
  const { url, sandbox } = registry();
  await page.goto(url);
  await openSection(page, CREATE);
  await page.getByLabel("Name").fill("Producer");
  await page.getByLabel("Environment").selectOption(sandbox.id);
  await page.getByRole("button", { name: "Create credential" }).click();
  const shown = await page.getByLabel("Agent token").inputValue();
  expect(shown).toMatch(TOKEN);
  await page.getByRole("link", { name: "Members" }).click();
  await expect(
    page.getByRole("heading", { name: "Members", exact: true }),
  ).toBeVisible();
  await page.goBack();
  await expect(row(page, "Producer")).toBeVisible();
  await expect(page.getByLabel("Agent token")).toHaveCount(0);
  expect((await kept(page)).includes(shown)).toBe(false);
});

test("if the answer is lost, trying again creates nothing twice and says that the token is lost", async ({
  page,
}) => {
  const { url, live } = registry();
  await page.goto(url);
  await openSection(page, CREATE);
  await page.getByLabel("Name").fill("Producer");
  await page.getByLabel("Environment").selectOption(live.id);
  api.override("createAgentCredential", "lose");
  await page.getByRole("button", { name: "Create credential" }).click();
  await expect(alerts(page)).toContainText("could not be reached");
  await page.getByRole("button", { name: "Create credential" }).click();
  await expect(
    page.getByText("was created by an earlier try whose answer was lost"),
  ).toBeVisible();
  await expect(page.getByLabel("Agent token")).toHaveCount(0);
  // The form that had the focus is gone. The message takes it, and the next stop is the way out.
  await expect(
    page.getByRole("status").filter({ hasText: "by an earlier try" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Done" })).toBeFocused();
  const keys = api
    .callsTo("createAgentCredential")
    .map((call) => call.headers["idempotency-key"]);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  expect(api.credentials).toHaveLength(1);
  await expect(row(page, "Producer")).toContainText("Shop / live");
});

test("revoking asks first, and Escape cancels", async ({ page }) => {
  const { organization, sandbox, url } = registry("admin");
  api.addCredential(organization.id, sandbox.id, "Old producer");
  api.addCredential(organization.id, sandbox.id, "Past producer", {
    status: "expired",
  });
  await page.goto(url);
  const item = row(page, "Old producer");
  const button = item.getByRole("button", { name: "Revoke Old producer" });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Revoke Old producer?" });
  await expect(dialog).toContainText("This cannot be undone.");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
  expect(api.callsTo("revokeAgentCredential")).toHaveLength(0);

  await button.click();
  await dialog.getByRole("button", { name: "Revoke credential" }).click();
  await expect(dialog).toBeHidden();
  await expect(item).toContainText("revoked");
  await expect(item.getByRole("button", { name: /^Revoke/ })).toHaveCount(0);
  await expect(item.getByRole("status")).toHaveText("Old producer is revoked.");
  // The button is gone, and the focus stays on its row.
  await expect(item).toBeFocused();
  const [revoke] = api.callsTo("revokeAgentCredential");
  expect(revoke?.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
  // An expired one can be revoked as well.
  await expect(
    page.getByRole("button", { name: "Revoke Past producer" }),
  ).toBeVisible();
});

test("when it is not known whether a credential was revoked, the page says so until it is", async ({
  page,
}) => {
  const { organization, sandbox, url } = registry();
  api.addCredential(organization.id, sandbox.id, "Leaked");
  await page.goto(url);
  const item = row(page, "Leaked");
  await item.getByRole("button", { name: "Revoke Leaked" }).click();
  const dialog = page.getByRole("dialog", { name: "Revoke Leaked?" });
  const confirm = dialog.getByRole("button", { name: "Revoke credential" });
  api.override(
    "revokeAgentCredential",
    error(503, "SERVICE_UNAVAILABLE", "The service is unavailable."),
  );
  await confirm.click();
  await expect(dialog).toContainText("its token may still work");
  api.override("revokeAgentCredential", "abort");
  await confirm.click();
  await expect(dialog).toContainText("could not be reached");
  await expect(dialog).toContainText("its token may still work");

  // A refusal is an answer: nothing was revoked.
  api.override("revokeAgentCredential", error(403, "FORBIDDEN", "No."));
  await confirm.click();
  await expect(dialog).toContainText("do not have permission");
  await expect(dialog).not.toContainText("may still work");

  // Closing the dialog early must not hide a failure that comes afterwards.
  api.override("revokeAgentCredential", "hold");
  await confirm.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  api.override(
    "revokeAgentCredential",
    error(503, "SERVICE_UNAVAILABLE", "The service is unavailable."),
  );
  await api.release();
  await expect(item).toContainText("its token may still work");
});

test("in an outage that fails the list as well, the warning about a revocation stays", async ({
  page,
}) => {
  const { organization, sandbox, url } = registry();
  api.addCredential(organization.id, sandbox.id, "Leaked");
  await page.goto(url);
  await row(page, "Leaked")
    .getByRole("button", { name: "Revoke Leaked" })
    .click();
  const down = error(503, "SERVICE_UNAVAILABLE", "The service is unavailable.");
  api.override("revokeAgentCredential", down);
  // The first try and its two retries.
  for (let n = 0; n < 3; n += 1) api.override("listAgentCredentials", down);
  const dialog = page.getByRole("dialog", { name: "Revoke Leaked?" });
  await dialog.getByRole("button", { name: "Revoke credential" }).click();
  // At once, not after the list has given up.
  await expect(dialog).toContainText("its token may still work", {
    timeout: 900,
  });
  await expect
    .poll(() => api.callsTo("listAgentCredentials").length, { timeout: 15_000 })
    .toBe(4);
  await expect(page.getByText("Try again", { exact: true })).toBeVisible();
  await expect(dialog).toContainText("its token may still work");
});

test("a double click or an edit while the credential is being created does not throw its token away", async ({
  page,
}) => {
  const { url, sandbox } = registry();
  await page.goto(url);
  await openSection(page, CREATE);
  const name = page.getByLabel("Name");
  await name.fill("Producer");
  await page.getByLabel("Environment").selectOption(sandbox.id);
  api.override("createAgentCredential", "hold");
  await page.getByRole("button", { name: "Create credential" }).dblclick();
  await name.focus();
  await page.keyboard.type(" two");
  await expect(name).toHaveValue("Producer");
  await api.release();
  await expect(page.getByLabel("Agent token")).toHaveValue(TOKEN);
  expect(api.callsTo("createAgentCredential")).toHaveLength(1);
});

test("a token on the screen goes when another user has signed in from another tab", async ({
  page,
}) => {
  const { url, sandbox } = registry();
  await page.clock.install();
  await page.goto(url);
  await openSection(page, CREATE);
  await page.getByLabel("Name").fill("Producer");
  await page.getByLabel("Environment").selectOption(sandbox.id);
  await page.getByRole("button", { name: "Create credential" }).click();
  const shown = await page.getByLabel("Agent token").inputValue();
  api.user = { name: "Bob Example", email: "bob@example.test" };
  // The session is checked when the window has the focus again after a minute.
  await page.clock.fastForward(61_000);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(page.getByTestId("user-name")).toHaveText("Bob Example");
  await expect(row(page, "Producer")).toBeVisible();
  await expect(page.getByLabel("Agent token")).toHaveCount(0);
  expect((await kept(page)).includes(shown)).toBe(false);
});

test("the services of an environment must have loaded before a credential for all of them is created", async ({
  page,
}) => {
  const { url, sandbox, checkout } = registry();
  await page.goto(url);
  await openSection(page, CREATE);
  await page.getByLabel("Name").fill("Producer");
  api.override("listServices", "hold");
  await page.getByLabel("Environment").selectOption(sandbox.id);
  const service = page.getByLabel("Service");
  await expect(service.locator("option")).toHaveText(["Loading services…"]);
  await expect(
    page.getByRole("button", { name: "Loading services…" }),
  ).toBeVisible();
  await page.getByLabel("Name").press("Enter");
  await api.release();
  await expect(service.locator("option")).toHaveCount(2);
  expect(api.callsTo("createAgentCredential")).toHaveLength(0);
  await service.selectOption(checkout.id);
  await page.getByRole("button", { name: "Create credential" }).click();
  await expect(page.getByLabel("Agent token")).toBeVisible();
});

test("loading, failure with a retry, no environments, and the API's reason for a refusal", async ({
  page,
}) => {
  const { url, sandbox, shop } = registry();
  api.override("listAgentCredentials", "hold");
  await page.goto(url);
  await expect(page.getByText("Loading agent credentials…")).toBeVisible();
  await api.release();
  await expect(page.getByText("No agent credentials yet.")).toBeVisible();

  for (let attempt = 0; attempt < 3; attempt += 1)
    api.override(
      "listAgentCredentials",
      error(503, "SERVICE_UNAVAILABLE", "The service is unavailable."),
    );
  await page.reload();
  await expect(alerts(page)).toContainText("Reference:", { timeout: 15_000 });
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("No agent credentials yet.")).toBeVisible();

  await openSection(page, CREATE);
  await page.getByLabel("Name").fill("Producer");
  await page.getByLabel("Environment").selectOption(sandbox.id);
  api.override(
    "createAgentCredential",
    error(409, "CREDENTIAL_LIMIT_REACHED", "Revoke one first."),
  );
  await page.getByRole("button", { name: "Create credential" }).click();
  await expect(alerts(page)).toContainText("Revoke one first.");

  // An archived system takes no new credentials.
  shop.status = "archived";
  await page.reload();
  await openSection(page, CREATE);
  await expect(page.getByLabel("Environment").locator("optgroup")).toHaveCount(
    1,
  );

  const empty = api.addOrganization("Empty");
  await page.goto(`/organizations/${empty.id}/agent-credentials`);
  await openSection(page, CREATE);
  await expect(page.getByText("there is none yet")).toBeVisible();
});

test("other roles are not offered the page, and are refused if they open it", async ({
  page,
}) => {
  for (const role of ["operator", "engineer", "viewer", "auditor"] as const) {
    const organization = api.addOrganization(`Seen by ${role}`, role);
    api.override("listAgentCredentials", error(403, "FORBIDDEN", "No."));
    await page.goto(`/organizations/${organization.id}/agent-credentials`);
    await expect(alerts(page)).toContainText(
      "You do not have permission to see the agent credentials of this organization.",
    );
    await expect(
      page.getByRole("link", { name: "Agent credentials" }),
    ).toHaveCount(0);
    await expect(page.locator("summary", { hasText: CREATE })).toHaveCount(0);
  }
});

test("an environment registered a moment ago can be chosen", async ({
  page,
}) => {
  const { organization, project, shop, url } = registry();
  await page.goto(url);
  await openSection(page, CREATE);
  await expect(page.getByLabel("Environment")).toBeVisible();
  await page.getByRole("link", { name: "Projects" }).click();
  await page.getByRole("link", { name: project.name }).click();
  await page.getByRole("link", { name: shop.name }).click();
  await openSection(page, "Register an environment");
  await page.getByLabel("Name").first().fill("fresh");
  await page.getByRole("button", { name: "Register environment" }).click();
  await expect(page.getByText("Environment fresh registered.")).toBeVisible();
  await page.getByRole("link", { name: "Agent credentials" }).click();
  await openSection(page, CREATE);
  await expect(
    page.getByLabel("Environment").locator("option", { hasText: "fresh" }),
  ).toHaveCount(1);
  expect(page.url()).toContain(organization.id);
});
