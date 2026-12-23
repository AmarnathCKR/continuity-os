import { expect, test } from "@playwright/test";
import { CSRF_TOKEN, error, FakeApi } from "./fake-api.ts";
import { alerts, openSection } from "./helpers.ts";

/** Members, invitations and invitation links, against the stand-in API. Chromium only. */
test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Page behaviour; one engine is enough");
});

let api: FakeApi;
test.beforeEach(async ({ page }) => {
  api = new FakeApi();
  await api.install(page);
});

const LINK = /^http:\/\/localhost:3000\/invitations\/accept#token=[\w-]{43}$/;

test("an owner invites someone; the link is shown once, with the token in the fragment", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  api.addMember(organization.id, "Alice", "owner", api.me);
  await page.goto(`/organizations/${organization.id}`);
  await page.getByRole("link", { name: "Members" }).click();
  await expect(
    page.getByRole("heading", { name: "Members", exact: true }),
  ).toBeVisible();

  await openSection(page, "Invite someone");
  await page.getByLabel("Email").fill("bob@example.test");
  const role = page.getByLabel("Role", { exact: true });
  expect(await role.locator("option").allTextContents()).toEqual([
    "admin",
    "operator",
    "engineer",
    "viewer",
    "auditor",
  ]);
  await expect(role).toHaveAccessibleDescription(/same permissions for now/);
  await role.selectOption("engineer");
  await page.getByRole("button", { name: "Create invitation" }).dblclick();

  const link = page.getByLabel("Invitation link");
  await expect(link).toHaveValue(LINK);
  expect(api.callsTo("createInvitation")).toHaveLength(1);
  const [create] = api.callsTo("createInvitation");
  expect(create?.body).toEqual({ email: "bob@example.test", role: "engineer" });
  expect(create?.headers["idempotency-key"]).toBeTruthy();
  const shown = await link.inputValue();

  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByLabel("Invitation link")).toHaveCount(0);
  const html = await page.content();
  expect(html.includes(shown.split("#token=")[1] ?? "-")).toBe(false);
  await expect(
    page.getByRole("listitem").filter({ hasText: "bob@example.test" }),
  ).toContainText("pending");
});

test("revoking an invitation asks first, and Escape cancels", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  api.addInvitation(organization.id, "carol@example.test", "viewer");
  await page.goto(`/organizations/${organization.id}/members`);
  const row = page
    .getByRole("listitem")
    .filter({ hasText: "carol@example.test" });

  await row.getByRole("button", { name: "Revoke" }).click();
  const dialog = page.getByRole("dialog", {
    name: "Revoke the invitation for carol@example.test?",
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("The link stops working at once.");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(api.callsTo("revokeInvitation")).toHaveLength(0);

  await row.getByRole("button", { name: "Revoke" }).click();
  await dialog.getByRole("button", { name: "Revoke invitation" }).click();
  await expect(row).toContainText("revoked");
  const [revoke] = api.callsTo("revokeInvitation");
  expect(revoke?.headers["x-csrf-token"]).toBe(CSRF_TOKEN);
});

test("an owner changes a role and disables a member after confirming; the last owner is kept", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  api.addMember(organization.id, "Alice", "owner", api.me);
  api.addMember(organization.id, "Bob", "viewer");
  await page.goto(`/organizations/${organization.id}/members`);
  await expect(
    page.getByRole("listitem").filter({ hasText: "Alice" }),
  ).toContainText("(you)");

  const bobRole = page.getByLabel("Role of Bob");
  await expect(bobRole).toHaveAccessibleDescription(/same permissions for now/);
  await bobRole.selectOption("engineer");
  const bob = page.getByRole("listitem").filter({ hasText: "Bob" });
  await bob.getByRole("button", { name: "Change role" }).click();
  await expect(bob).toContainText("Bob is now engineer.");
  expect(api.callsTo("updateMember")[0]?.body).toEqual({ role: "engineer" });

  await bob.getByRole("button", { name: "Disable" }).click();
  const dialog = page.getByRole("dialog", { name: "Disable Bob?" });
  await expect(dialog).toContainText("loses access to Acme at once");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(api.callsTo("updateMember")).toHaveLength(1);
  await bob.getByRole("button", { name: "Disable" }).click();
  await dialog.getByRole("button", { name: "Disable member" }).click();
  await expect(bob).toContainText("Disabled");
  expect(api.callsTo("updateMember")[1]?.body).toEqual({ status: "disabled" });

  // The only active owner cannot step down; the API's reason is shown.
  await page.getByLabel("Role of Alice").selectOption("admin");
  const alice = page.getByRole("listitem").filter({ hasText: "Alice" });
  await alice.getByRole("button", { name: "Change role" }).click();
  await expect(alerts(page)).toContainText("needs another active owner");
});

test("admins cannot change owners or make one; readers see members without controls; auditors are refused", async ({
  page,
}) => {
  const administered = api.addOrganization("Administered", "admin");
  api.addMember(administered.id, "Olivia", "owner");
  api.addMember(administered.id, "Bob", "viewer");
  await page.goto(`/organizations/${administered.id}/members`);
  await expect(page.getByLabel("Role of Bob")).toBeVisible();
  await expect(page.getByLabel("Role of Olivia")).toHaveCount(0);
  expect(
    await page.getByLabel("Role of Bob").locator("option").allTextContents(),
  ).not.toContain("owner");

  const viewed = api.addOrganization("Viewed", "viewer");
  api.addMember(viewed.id, "Bob", "admin");
  await page.goto(`/organizations/${viewed.id}/members`);
  await expect(
    page.getByRole("listitem").filter({ hasText: "Bob" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Change role" })).toHaveCount(
    0,
  );
  await expect(page.getByRole("heading", { name: "Invitations" })).toHaveCount(
    0,
  );
  expect(
    api
      .callsTo("listInvitations")
      .filter((call) => call.path.organizationId === viewed.id),
  ).toHaveLength(0);

  const audited = api.addOrganization("Audited", "auditor");
  api.override("listMembers", error(403, "FORBIDDEN", "No."));
  await page.goto(`/organizations/${audited.id}/members`);
  await expect(alerts(page)).toContainText(
    "You do not have permission to see the members of this organization.",
  );
});

test("signed in, opening a link takes the token out of the address at once, and accepting opens the organization", async ({
  page,
}) => {
  const organization = api.addOrganization("Acme");
  const { token } = api.addInvitation(
    organization.id,
    "alice@example.test",
    "viewer",
  );
  await page.goto(`/invitations/accept#token=${token}`);
  await expect(
    page.getByRole("heading", { name: "Accept the invitation" }),
  ).toBeVisible();
  expect(page.url()).toBe("http://localhost:3000/invitations/accept");
  const stored = await page.evaluate(() =>
    JSON.stringify([
      { ...localStorage },
      { ...sessionStorage },
      document.cookie,
    ]),
  );
  expect(stored.includes(token)).toBe(false);

  await page.getByRole("button", { name: "Accept invitation" }).click();
  await expect(page).toHaveURL(
    `http://localhost:3000/organizations/${organization.id}?joined=1`,
  );
  await expect(
    page.getByRole("status").filter({ hasText: "You joined" }),
  ).toHaveText(/You joined Acme as viewer\./);
  const [accept] = api.callsTo("acceptInvitation");
  expect(accept?.body).toEqual({ token });
  expect(accept?.headers["x-csrf-token"]).toBe(CSRF_TOKEN);

  // Going back does not bring the token back either.
  await page.goBack();
  expect(page.url()).not.toContain(token);
});

test("signed in with the wrong account, a refused invitation says why", async ({
  page,
}) => {
  await page.goto(`/invitations/accept#token=${"x".repeat(43)}`);
  await page.getByRole("button", { name: "Accept invitation" }).click();
  await expect(alerts(page)).toContainText("This invitation cannot be used.");
  await expect(
    page.getByRole("button", { name: "Accept invitation" }),
  ).toHaveCount(0);
});

test("signed out, the token is posted in a form to the console server and never put in an address", async ({
  page,
}) => {
  api.signedIn = false;
  const organization = api.addOrganization("Acme");
  const { token } = api.addInvitation(
    organization.id,
    "bob@example.test",
    "viewer",
  );
  const addresses: string[] = [];
  page.on("request", (request) => addresses.push(request.url()));
  let posted:
    | { method: string; body: string | null; origin: string | undefined }
    | undefined;
  await page.route("**/auth/invitation", (route) => {
    const request = route.request();
    posted = {
      method: request.method(),
      body: request.postData(),
      origin: request.headers().origin,
    };
    return route.fulfill({
      contentType: "text/html",
      body: "<p>Signing in</p>",
    });
  });

  await page.goto(`/invitations/accept#token=${token}`);
  await expect(
    page.getByRole("heading", {
      name: "You have been invited to ContinuityOS",
    }),
  ).toBeVisible();
  expect(page.url()).not.toContain(token);
  await page.getByRole("button", { name: "Sign in to accept" }).click();
  await expect(page.getByText("Signing in")).toBeVisible();

  expect(posted).toEqual({
    method: "POST",
    body: `token=${token}`,
    origin: "http://localhost:3000",
  });
  // The fragment never leaves the browser; no address the page requested contains the token.
  expect(addresses.filter((address) => address.includes(token))).toEqual([]);
});

test("incomplete links and refused outcomes explain what to do", async ({
  page,
}) => {
  await page.goto("/invitations/accept#token=short");
  await expect(
    page.getByRole("heading", { name: "Incomplete invitation link" }),
  ).toBeVisible();
  await page.goto("/invitations/accept?outcome=invalid");
  await expect(page.getByText("This invitation cannot be used.")).toBeVisible();
  await page.goto("/invitations/accept?outcome=unavailable");
  await expect(page.getByText("The service was unavailable")).toBeVisible();
});
