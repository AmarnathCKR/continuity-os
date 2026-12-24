import { expect, test } from "@playwright/test";
import { alerts, apiChange, idIn, keycloak, signedIn } from "./helpers.ts";

/**
 * Milestone 1's outcome, end to end (docs/planning/milestone-1-control-plane.md, task 12): a user
 * signs in, creates an organization, invites a second user and registers sample-commerce with a
 * sandbox environment. No other organization's user can see or change it.
 */

test("an owner sets up an organization, a second user joins by invitation, and an outsider is refused", async ({
  browser,
}, testInfo) => {
  const name = `E2E ${testInfo.project.name} ${Date.now().toString(36)}`;

  // alice creates an organization and invites bob as an engineer.
  const alice = await signedIn(browser, "alice");
  await alice.getByRole("link", { name: "Create organization" }).click();
  await alice.getByLabel("Name").fill(name);
  await alice.getByRole("button", { name: "Create organization" }).click();
  await expect(alice.getByText("No projects yet.")).toBeVisible();
  const organizationId = idIn(alice.url(), "organizations");

  await alice.getByRole("link", { name: "Members" }).click();
  await alice.locator("summary", { hasText: "Invite someone" }).click();
  await alice.getByLabel("Email").fill("bob@example.test");
  await alice.getByLabel("Role", { exact: true }).selectOption("engineer");
  await alice.getByRole("button", { name: "Create invitation" }).click();
  const link = await alice.getByLabel("Invitation link").inputValue();
  const token = link.split("#token=")[1] ?? "";
  expect(token).toMatch(/^[\w-]{43}$/);

  // bob opens the link while signed out, signs in and joins.
  const bob = await (await browser.newContext()).newPage();
  const bobAddresses: string[] = [];
  bob.on("request", (request) => bobAddresses.push(request.url()));
  await bob.goto(link);
  await bob.getByRole("button", { name: "Sign in to accept" }).click();
  await keycloak(bob, "bob");
  await expect(bob.getByText(`You joined ${name} as engineer.`)).toBeVisible();
  expect(bobAddresses.filter((address) => address.includes(token))).toEqual([]);

  // alice registers sample-commerce with a sandbox environment and a service.
  await alice.getByRole("link", { name: "Projects" }).click();
  await alice.locator("summary", { hasText: "Create a project" }).click();
  await alice.getByLabel("Name").fill("Commerce");
  await alice.getByRole("button", { name: "Create project" }).click();
  await alice.getByRole("link", { name: "Commerce" }).click();
  await alice.locator("summary", { hasText: "Register a system" }).click();
  await alice.getByLabel("Name").fill("sample-commerce");
  await alice.getByLabel("Tags").fill("tier-1");
  await alice.getByRole("button", { name: "Register system" }).click();
  await alice.getByRole("link", { name: "sample-commerce" }).click();
  await expect(
    alice.getByRole("heading", { name: "sample-commerce" }),
  ).toBeVisible();
  const systemId = idIn(alice.url(), "systems");

  await alice
    .locator("summary", { hasText: "Register an environment" })
    .click();
  await alice.getByLabel("Name").first().fill("sandbox");
  await alice.getByLabel("Kind").selectOption("sandbox");
  await alice.getByRole("button", { name: "Register environment" }).click();
  await expect(
    alice.getByText("Environment sandbox registered."),
  ).toBeVisible();
  await alice.locator("summary", { hasText: "Register a service" }).click();
  const serviceForm = alice.locator("form").filter({ hasText: "Runs in" });
  await serviceForm.getByLabel("Name").fill("checkout-api");
  await serviceForm.getByRole("checkbox", { name: /sandbox/ }).check();
  await serviceForm.getByRole("button", { name: "Register service" }).click();
  await expect(
    alice.getByText("Service checkout-api registered."),
  ).toBeVisible();

  // bob, an engineer, can see the system but is offered no changes, and the API refuses one.
  await bob.goto(`/organizations/${organizationId}/systems/${systemId}`);
  await expect(
    bob.getByRole("heading", { name: "sample-commerce" }),
  ).toBeVisible();
  await expect(bob.getByText("checkout-api")).toBeVisible();
  await expect(bob.locator("summary")).toHaveCount(0);
  const refusedChange = await apiChange(
    bob,
    `/api/v1/organizations/${organizationId}/projects`,
    { name: "Not allowed", slug: "not-allowed" },
  );
  expect(refusedChange.status()).toBe(403);
  expect(
    ((await refusedChange.json()) as { error: { code: string } }).error.code,
  ).toBe("FORBIDDEN");

  // carol belongs to another organization, if any: neither the pages nor the API reveal this one.
  const carol = await signedIn(browser, "carol");
  await expect(carol.getByText(name)).toHaveCount(0);
  await carol.goto(`/organizations/${organizationId}/systems/${systemId}`);
  await expect(alerts(carol)).toContainText("This organization was not found.");
  await expect(carol.getByText("sample-commerce")).toHaveCount(0);
  for (const path of [
    `/api/v1/organizations/${organizationId}`,
    `/api/v1/organizations/${organizationId}/systems/${systemId}`,
    `/api/v1/organizations/${organizationId}/services?systemId=${systemId}`,
  ]) {
    const response = await carol.request.get(path);
    expect(response.status(), path).toBe(404);
  }
  const carolChange = await apiChange(
    carol,
    `/api/v1/organizations/${organizationId}/projects`,
    { name: "Intruder", slug: "intruder" },
  );
  expect(carolChange.status()).toBe(404);

  // alice sees bob as a member and the invitation as accepted.
  await alice.goto(`/organizations/${organizationId}/members`);
  await expect(
    alice.getByRole("listitem").filter({ hasText: "Bob Example" }),
  ).toContainText("Role: engineer");
  const invitations = alice
    .locator("section")
    .filter({ has: alice.getByRole("heading", { name: "Invitations" }) });
  await expect(
    invitations.getByRole("listitem").filter({ hasText: "bob@example.test" }),
  ).toContainText("accepted");
});
