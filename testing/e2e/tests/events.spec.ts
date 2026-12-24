import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { alerts, apiChange, signedIn } from "./helpers.ts";

/**
 * Milestone 2's outcome, end to end (docs/planning/milestone-2-event-ingestion.md, task 12): a sample
 * application sends events with a revocable credential made in the console. Lost answers create no duplicates,
 * and members see each business transaction as a timeline. Nobody else can.
 */
const { INGEST_PORT = "8090" } = readRootEnv(["INGEST_PORT"]);
const GATEWAY = `http://127.0.0.1:${INGEST_PORT}`;
const CHECKOUTS = 10;
const STEPS = ["order.created", "payment.captured", "order.completed"].map(
  (step) => `com.continuityos.${step}`,
);

/** `make simulate` with another token: a shop whose proxy loses one in three of the gateway's answers. */
const simulate = (token: string) =>
  new Promise<{ code: number; output: string }>((resolve) => {
    execFile(
      process.execPath,
      [
        fileURLToPath(
          new URL("../../../apps/sample-commerce/src/main.ts", import.meta.url),
        ),
        String(CHECKOUTS),
      ],
      {
        env: {
          PATH: process.env.PATH,
          SAMPLE_COMMERCE_INGEST_URL: GATEWAY,
          SAMPLE_COMMERCE_AGENT_TOKEN: token,
        },
      },
      (error, stdout, stderr) =>
        resolve({ code: error ? 1 : 0, output: stdout + stderr }),
    );
  });

const numberAfter = (output: string, label: string) =>
  Number(new RegExp(`${label}\\s+(\\d+)`).exec(output)?.[1]);

/** Creates something through the console's API and returns it. The registry's own pages have their own journey. */
async function create<T = { id: string }>(
  page: Page,
  path: string,
  body: unknown,
): Promise<T> {
  const response = await apiChange(page, `/api/v1${path}`, body);
  expect(response.status(), path).toBe(201);
  return (await response.json()) as T;
}

test("events sent despite lost answers appear once, in order, only to members who may see them, until the credential is revoked", async ({
  browser,
}, testInfo) => {
  const name = `Events ${testInfo.project.name} ${Date.now().toString(36)}`;
  const alice = await signedIn(browser, "alice");
  const { id } = await create(alice, "/organizations", {
    name,
    slug: name.toLowerCase().replaceAll(" ", "-"),
  });
  const org = `/organizations/${id}`;
  const project = await create(alice, `${org}/projects`, {
    name: "Commerce",
    slug: "commerce",
  });
  const system = await create(alice, `${org}/systems`, {
    projectId: project.id,
    name: "Sample Commerce",
    slug: "sample-commerce",
  });
  const environment = await create(alice, `${org}/environments`, {
    systemId: system.id,
    name: "sandbox",
    kind: "sandbox",
  });

  // alice creates a credential in the console and copies its token.
  await alice.goto(org);
  await alice.getByRole("link", { name: "Agent credentials" }).click();
  await alice
    .locator("summary", { hasText: "Create an agent credential" })
    .click();
  await alice.getByLabel("Name").fill("Sample shop");
  await alice.getByLabel("Environment").selectOption(environment.id);
  await alice.getByRole("button", { name: "Create credential" }).click();
  const token = await alice.getByLabel("Agent token").inputValue();
  expect(token).toMatch(/^cos_agent_[\w-]{43}$/);
  await alice.getByRole("button", { name: "Done" }).click();

  // The shop sends its checkouts. Some answers are lost, so it sends those events again.
  const sent = await simulate(token);
  expect(sent.code, sent.output).toBe(0);
  const events = CHECKOUTS * STEPS.length;
  expect(numberAfter(sent.output, "events sent")).toBe(events);
  expect(numberAfter(sent.output, "answers lost")).toBeGreaterThan(0);
  expect(numberAfter(sent.output, "duplicate")).toBeGreaterThan(0);

  // Each event is in the explorer once.
  await alice.getByRole("link", { name: "Events", exact: true }).click();
  await expect(alice.getByText(`${events} events shown`)).toHaveText(
    `${events} events shown`,
  );
  const records = await alice
    .locator("main li a[href*='/events/']")
    .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  expect(new Set(records).size).toBe(events);
  const listed = (await (
    await alice.request.get(`/api/v1${org}/events?limit=100`)
  ).json()) as { items: { id: string; source: string; cosrecordid: string }[] };
  expect(
    new Set(listed.items.map((item) => `${item.source} ${item.id}`)).size,
  ).toBe(events);

  // The relay and the worker have built one correlation for each checkout, and each timeline is in order.
  await alice.getByRole("link", { name: "Correlations" }).click();
  const checkouts = alice
    .getByRole("listitem")
    .filter({ hasText: `${STEPS.length} events` });
  await expect(async () => {
    await alice.getByRole("button", { name: "Refresh" }).click();
    await expect(checkouts).toHaveCount(CHECKOUTS, { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  const timelines = await checkouts
    .getByRole("link")
    .evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  expect(new Set(timelines).size).toBe(CHECKOUTS);
  for (const timeline of timelines) {
    await alice.goto(timeline ?? "");
    await expect(alice.locator("main li a[href*='/events/']")).toHaveText(
      STEPS,
    );
  }

  // bob, a viewer, is offered none of it and refused all of it.
  const { token: invitation } = await create<{ token: string }>(
    alice,
    `${org}/members/invitations`,
    { email: "bob@example.test", role: "viewer" },
  );
  const bob = await signedIn(browser, "bob");
  const joined = await apiChange(bob, "/api/v1/invitations/accept", {
    token: invitation,
  });
  expect(joined.status()).toBe(200);
  await bob.goto(org);
  await expect(bob.getByRole("link", { name: "Members" })).toBeVisible();
  for (const link of ["Events", "Correlations", "Agent credentials"])
    await expect(bob.getByRole("link", { name: link })).toHaveCount(0);
  // carol is not a member, and learns nothing, not even that the event exists.
  const carol = await signedIn(browser, "carol");
  const record = listed.items[0]?.cosrecordid;
  for (const path of [
    "/events",
    `/events/${record}`,
    "/correlations",
    "/agent-credentials",
  ]) {
    await bob.goto(org + path);
    await expect(alerts(bob)).toContainText("You do not have permission");
    await carol.goto(org + path);
    await expect(alerts(carol)).toContainText(
      "This organization was not found.",
    );
    expect((await bob.request.get(`/api/v1${org}${path}`)).status()).toBe(403);
    expect((await carol.request.get(`/api/v1${org}${path}`)).status()).toBe(
      404,
    );
  }

  // Once alice revokes the credential, the gateway refuses the shop. What it sent stays.
  await alice.goto(`${org}/agent-credentials`);
  await alice.getByRole("button", { name: "Revoke Sample shop" }).click();
  await alice.getByRole("button", { name: "Revoke credential" }).click();
  await expect(alice.getByText("Sample shop is revoked.")).toBeVisible();
  const refused = await fetch(`${GATEWAY}/ingest/v1/events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: '{"events":[{}]}',
  });
  expect(refused.status).toBe(401);
  const again = await simulate(token);
  expect(again.code).toBe(1);
  expect(again.output).toContain("The gateway refused the token");
  await alice.getByRole("link", { name: "Events it sent" }).click();
  await expect(alice.getByText(`${events} events shown`)).toBeVisible();
});
