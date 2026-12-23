import type { Correlation } from "@continuityos/api-client";
import { expect, type Page, test } from "@playwright/test";
import { error, FakeApi } from "./fake-api.ts";
import { alerts, tabTo } from "./helpers.ts";

/** The event explorer, against the stand-in API. Chromium only. */
test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Page behaviour; one engine is enough");
});

let api: FakeApi;
test.beforeEach(async ({ page }) => {
  api = new FakeApi();
  await api.install(page);
});

/** An organization whose system Shop has two environments. */
function shop(role: "owner" | "engineer" = "engineer") {
  const organization = api.addOrganization("Acme", role);
  const project = api.addProject(organization.id, "Commerce");
  const system = api.addSystem(organization.id, project.id, "Shop");
  const sandbox = api.addEnvironment(organization.id, system.id, "sandbox");
  const live = api.addEnvironment(
    organization.id,
    system.id,
    "live",
    "staging",
  );
  const base = `/organizations/${organization.id}`;
  return { org: organization.id, sandbox, live, base };
}

const types = (page: Page) =>
  page.getByRole("main").locator("li a[href*='/events/']").allTextContents();

test("with the keyboard alone, events are listed newest first, filtered, and opened", async ({
  page,
}) => {
  const { org, sandbox, live, base } = shop();
  api.addEvent(org, sandbox.id, "order.created", "2026-12-23T09:00:00.000001Z");
  // Later than the first, although its text sorts before it.
  api.addEvent(org, sandbox.id, "order.paid", "2026-12-23T03:00:00-07:00");
  api.addEvent(org, live.id, "order.created", "2026-12-23T09:30:00Z");
  await page.goto(base);
  await tabTo(page, page.getByRole("link", { name: "Events", exact: true }));
  await page.keyboard.press("Enter");
  await expect(page.getByText("Shop / live")).toBeVisible();
  expect(await types(page)).toEqual([
    "order.paid",
    "order.created",
    "order.created",
  ]);

  await tabTo(page, page.getByLabel("Type"));
  await page.keyboard.type("order.created");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${base}/events?type=order.created`);
  // The form was replaced. The focus goes on to the results, which are announced.
  await expect(page.getByRole("heading", { name: "Results" })).toBeFocused();
  await expect(page.getByText("2 events shown")).toHaveAttribute(
    "role",
    "status",
  );
  await expect.poll(() => types(page)).toHaveLength(2);

  await page.getByLabel("Environment").selectOption(live.id);
  await tabTo(page, page.getByRole("button", { name: "Apply filters" }));
  await page.keyboard.press("Enter");
  await expect.poll(() => types(page)).toHaveLength(1);
  const last = api.callsTo("listEvents").at(-1);
  expect(Object.fromEntries(last?.query ?? [])).toEqual({
    environmentId: live.id,
    type: "order.created",
    order: "desc",
    limit: "50",
  });

  // The address holds the filters, so going back brings back the list and the fields.
  await page.goBack();
  await expect.poll(() => types(page)).toHaveLength(2);
  await expect(page.getByLabel("Environment")).toHaveValue("");
  await expect(page.getByLabel("Type")).toHaveValue("order.created");
  await page.getByRole("link", { name: "Clear filters" }).click();
  await expect(page.getByRole("heading", { name: "Results" })).toBeFocused();
  await expect.poll(() => types(page)).toHaveLength(3);
  await expect(page.getByLabel("Type")).toHaveValue("");

  const paid = page.getByRole("link", { name: "order.paid" });
  await tabTo(page, paid);
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "order.paid", level: 1 }),
  ).toBeVisible();
  await expect(page.getByText("2026-12-23T03:00:00-07:00")).toBeVisible();
});

test.describe("in another time zone", () => {
  test.use({ timezoneId: "Asia/Kolkata" });
  test("times are entered and shown in the reader's own, and sent in UTC", async ({
    page,
  }) => {
    const { org, sandbox, base } = shop();
    api.addEvent(org, sandbox.id, "order.created", "2026-12-23T03:59:59Z");
    api.addEvent(org, sandbox.id, "order.paid", "2026-12-23T04:00:00.250Z");
    await page.goto(`${base}/events`);
    await page.getByLabel("From").fill("2026-12-23T09:30");
    await page.getByLabel("Before").fill("2026-12-23T10:30");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect.poll(() => types(page)).toEqual(["order.paid"]);
    const query = api.callsTo("listEvents").at(-1)?.query;
    expect(query?.get("from")).toBe("2026-12-23T04:00:00.000Z");
    expect(query?.get("to")).toBe("2026-12-23T05:00:00.000Z");
    await expect(page.getByRole("time")).toContainText("9:30:00.250");
    // The fields still show what was entered.
    await expect(page.getByLabel("From")).toHaveValue("2026-12-23T09:30");
  });
});

test("whatever a producer sends is shown as text: no script runs and no address becomes a link", async ({
  page,
}) => {
  const { org, sandbox, base } = shop();
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  const script = "<img src=x onerror=alert(1)><script>alert(2)</script>";
  const uri = "javascript:alert(3)";
  const event = api.addEvent(
    org,
    sandbox.id,
    "order.created",
    "2026-12-23T09:00:00Z",
    {
      source: uri,
      dataschema: uri,
      subject: script,
      correlationid: `${script}&x=1#y`,
      // Names that every JavaScript object has already.
      constructor: "an extension",
      level: 7,
      urgent: false,
    } as object,
    `{"html":"${script}","link":"${uri}","amount":12345678901234567890,"price":1.10,"hidden":"a\\u202eb","__proto__":{"x":1}}`,
  );
  await page.goto(`${base}/events`);
  await expect(page.getByText(`From ${uri}`)).toBeVisible();
  await page.getByRole("link", { name: "order.created" }).click();

  const data = page.getByRole("region", { name: "Event data" });
  await expect(data).toContainText(`"html": "${script}"`);
  await expect(data).toContainText(`"link": "${uri}"`);
  // Exact, although JavaScript would round the first and shorten the second.
  await expect(data).toContainText('"amount": 12345678901234567890');
  await expect(data).toContainText('"price": 1.10');
  await expect(data).toContainText('"hidden": "a\\u202eb"');
  await expect(data).toContainText('"__proto__": {');
  await expect(page.locator("dd").filter({ hasText: script })).toHaveCount(2);
  await expect(page.locator("dd").filter({ hasText: uri })).toHaveCount(2);
  const others = page.locator("section", { hasText: "Other attributes" });
  await expect(others.locator("dt")).toHaveText([
    "constructor",
    "level",
    "urgent",
  ]);
  await expect(others.locator("dd")).toHaveText(["an extension", "7", "false"]);

  // The timeline's address carries the correlation ID whole.
  await page
    .locator("dd")
    .getByRole("link", { name: /onerror/ })
    .click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText(script);
  await expect
    .poll(() => api.callsTo("listEvents").at(-1)?.query.get("correlationId"))
    .toBe(event.correlationid);
  for (const path of [`/events/${event.cosrecordid}`, "/events"]) {
    await page.goto(base + path);
    await expect(page.getByText(uri).first()).toBeVisible();
    const links = await page
      .locator("a")
      .evaluateAll((items) => items.map((item) => item.getAttribute("href")));
    expect(links.filter((href) => !href?.startsWith("/"))).toEqual([]);
    expect(await page.locator("main img, main script").count()).toBe(0);
  }
  expect(dialogs).toEqual([]);
});

test("a correlation leads to its timeline, oldest first, within its environment", async ({
  page,
}) => {
  const { org, sandbox, live, base } = shop();
  api.addEvent(org, sandbox.id, "order.completed", "2026-12-23T09:00:02Z", {
    causationid: "e-3",
  });
  api.addEvent(org, sandbox.id, "order.created", "2026-12-23T09:00:00Z");
  api.addEvent(org, sandbox.id, "payment.captured", "2026-12-23T09:00:01Z", {
    cosclockskew: true,
  });
  // The same ID elsewhere is another correlation.
  api.addEvent(org, live.id, "order.refunded", "2026-12-23T09:00:01Z");
  const summary: Correlation = {
    environmentId: sandbox.id,
    correlationId: "order-1",
    firstEventTime: "2026-12-23T09:00:00Z",
    lastEventTime: "2026-12-23T09:00:02Z",
    eventCount: 3,
    latestType: "order.completed",
    latestRecordId: crypto.randomUUID(),
  };
  api.correlations.push(summary);
  await page.goto(base);
  await page.getByRole("link", { name: "Correlations" }).click();
  const item = page.getByRole("listitem").filter({ hasText: "latest:" });
  await expect(item).toContainText("3 events");
  await expect(item).toContainText("order.completed");
  await item.getByRole("link", { name: "order-1" }).click();
  await expect(
    page.getByRole("heading", { name: "Timeline of order-1" }),
  ).toBeVisible();
  await expect
    .poll(() => types(page))
    .toEqual(["order.created", "payment.captured", "order.completed"]);
  const steps = page.locator("ol li").filter({ has: page.locator("time") });
  await expect(steps.nth(1)).toContainText("clock differs");
  await expect(steps.nth(2)).toContainText("caused by e-3");
  await expect(
    page.getByRole("link", { name: "Correlations", exact: true }).first(),
  ).toHaveAttribute("aria-current", "page");

  await page.goto(`${base}/correlations/timeline?correlationId=order-1`);
  await expect(alerts(page)).toContainText("This correlation was not found.");
});

test("more events are loaded with the same filters, and a failed refresh keeps what is shown", async ({
  page,
}) => {
  const { org, sandbox, base } = shop();
  const [first, second] = ["2026-12-23T09:00:02Z", "2026-12-23T09:00:01Z"].map(
    (time, index) => api.addEvent(org, sandbox.id, `order.n${index}`, time),
  );
  api.override("listEvents", {
    status: 200,
    json: { items: [first], nextCursor: "next-page" },
  });
  const down = error(503, "SERVICE_UNAVAILABLE", "The service is unavailable.");
  for (let n = 0; n < 3; n += 1) api.override("listEvents", down);
  api.override("listEvents", {
    status: 200,
    json: { items: [second], nextCursor: null },
  });
  await page.goto(`${base}/events?environmentId=${sandbox.id}`);
  await expect(
    page.getByText("1 event shown, and there are more"),
  ).toBeVisible();
  await expect.poll(() => types(page)).toEqual(["order.n0"]);
  await page.getByRole("button", { name: "Load more" }).click();
  // The next page fails: the notice is where the button was, and trying again reads that page.
  const notice = alerts(page);
  await expect(notice).toBeVisible({ timeout: 15_000 });
  expect(
    await notice.evaluate((element) =>
      Boolean(
        element.compareDocumentPosition(
          document.querySelector("main li a[href*='/events/']") as Node,
        ) & Node.DOCUMENT_POSITION_PRECEDING,
      ),
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => types(page)).toEqual(["order.n0", "order.n1"]);
  const more = api.callsTo("listEvents").at(-1)?.query;
  expect(more?.get("cursor")).toBe("next-page");
  expect(more?.get("environmentId")).toBe(sandbox.id);
  await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);

  for (let n = 0; n < 3; n += 1) api.override("listEvents", down);
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(alerts(page)).toContainText("The service is unavailable.", {
    timeout: 15_000,
  });
  expect(await types(page)).toEqual(["order.n0", "order.n1"]);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(alerts(page)).toHaveCount(0);

  // Someone who is no longer a member gets "not found", and must not keep the rows.
  api.override("listEvents", error(404, "NOT_FOUND", "Not found."));
  await page.getByRole("button", { name: "Refresh" }).click();
  await expect(alerts(page)).toContainText("was not found");
  expect(await types(page)).toEqual([]);
});

test("text that differs only in what cannot be seen looks different, and right-to-left data keeps its order", async ({
  page,
}) => {
  const { org, sandbox, base } = shop();
  const ids = ["order-1", "order-1 ", " ", "order-1\ufe0f"];
  for (const [index, correlationid] of ids.entries())
    api.addEvent(
      org,
      sandbox.id,
      "order.created",
      `2026-12-23T09:00:0${index}Z`,
      { correlationid },
      '{"\u05d0 1":2}',
    );
  await page.goto(`${base}/events`);
  const links = page.locator("main li a[href*='timeline']");
  await expect(links).toHaveText([
    "order-1U+FE0F",
    "U+0020",
    "order-1U+0020",
    "order-1",
  ]);
  await links.nth(2).click();
  await expect.poll(() => types(page)).toHaveLength(1);
  expect(api.callsTo("listEvents").at(-1)?.query.get("correlationId")).toBe(
    "order-1 ",
  );

  await page.getByRole("link", { name: "order.created" }).click();
  // The value 2 must stand to the right of its key, as in any other line.
  const positions = await page.locator("pre").evaluate((pre) => {
    const at = (character: string) => {
      const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = node.textContent?.indexOf(character) ?? -1;
        if (index < 0) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        return range.getBoundingClientRect().left;
      }
      return Number.NaN;
    };
    return { key: at("1"), value: at("2") };
  });
  expect(positions.value).toBeGreaterThan(positions.key);
});

test("filters that the form cannot show whole are kept, and a year has four digits", async ({
  page,
}) => {
  const { base } = shop();
  const unknown = crypto.randomUUID();
  await page.goto(
    `${base}/events?environmentId=${unknown}&from=2026-12-23T09:30:10Z&to=2026-12-23T09:30:45Z`,
  );
  await expect(page.getByLabel("Environment")).toHaveValue(unknown);
  await page.getByLabel("Type").fill("order.created");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/type=/);
  await expect
    .poll(() =>
      Object.fromEntries(api.callsTo("listEvents").at(-1)?.query ?? []),
    )
    .toMatchObject({
      environmentId: unknown,
      from: "2026-12-23T09:30:10Z",
      to: "2026-12-23T09:30:45Z",
      type: "order.created",
    });
  const calls = api.callsTo("listEvents").length;
  await page.getByLabel("From").evaluate((field: HTMLInputElement) => {
    field.value = "202612-01-01T09:30";
  });
  await page.getByRole("button", { name: "Apply filters" }).click();
  expect(
    await page
      .getByLabel("From")
      .evaluate((field: HTMLInputElement) => field.validity.rangeOverflow),
  ).toBe(true);
  expect(api.callsTo("listEvents")).toHaveLength(calls);
});

test("an event that is open is not read again, so an outage cannot take it away", async ({
  page,
}) => {
  const { org, sandbox, base } = shop();
  const event = api.addEvent(
    org,
    sandbox.id,
    "order.created",
    "2026-12-23T09:00:00Z",
  );
  await page.clock.install();
  await page.goto(`${base}/events/${event.cosrecordid}`);
  await expect(page.getByRole("region", { name: "Event data" })).toBeVisible();
  await page.clock.fastForward(120_000);
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange")),
  );
  await page.clock.fastForward(5_000);
  await expect(page.getByRole("region", { name: "Event data" })).toBeVisible();
  expect(api.callsTo("getEvent")).toHaveLength(1);
});

test("loading, empty, refused, not found and failed are told apart", async ({
  page,
}) => {
  const { base } = shop();
  api.override("listEvents", "hold");
  await page.goto(`${base}/events`);
  await expect(page.getByText("Loading events…")).toBeVisible();
  await api.release();
  await expect(page.getByText("No events yet.")).toBeVisible();
  await page.goto(`${base}/events?type=order.created`);
  await expect(page.getByText("No events match these filters.")).toBeVisible();
  // The API's refusal of a filter from an edited address is shown, not hidden.
  api.override(
    "listEvents",
    error(400, "VALIDATION_FAILED", "The request is not valid."),
  );
  await page.goto(`${base}/events?environmentId=nonsense`);
  await expect(alerts(page)).toContainText("The request is not valid.");
  await page.goto(`${base}/correlations`);
  await expect(page.getByText("No correlations yet.")).toBeVisible();

  await page.goto(`${base}/events/${crypto.randomUUID()}`);
  await expect(alerts(page)).toContainText("This event was not found.");
  await page.goto(`${base}/events/nonsense`);
  await expect(alerts(page)).toContainText("This event was not found.");

  for (const role of ["viewer", "auditor"] as const) {
    const { id } = api.addOrganization(`Seen by ${role}`, role);
    for (const [path, operation] of [
      ["events", "listEvents"],
      ["correlations", "listCorrelations"],
    ] as const) {
      api.override(operation, error(403, "FORBIDDEN", "No."));
      await page.goto(`/organizations/${id}/${path}`);
      await expect(alerts(page)).toContainText(
        `You do not have permission to see the ${path} of this organization.`,
      );
    }
    for (const name of ["Events", "Correlations"])
      await expect(
        page
          .getByRole("navigation", { name: "Organization sections" })
          .getByRole("link", { name }),
      ).toHaveCount(0);
  }
});

test("large data is cut until the reader asks for all of it", async ({
  page,
}) => {
  const { org, sandbox, base } = shop();
  const numbers = Array.from({ length: 52_000 }, () => "1e20").join(",");
  const event = api.addEvent(
    org,
    sandbox.id,
    "order.created",
    "2026-12-23T09:00:00Z",
    {},
    // As the API writes the largest event with the default limit: 1.1 MB.
    `{"n":[${numbers.replaceAll("1e20", "100000000000000000000")}],"end":"the end"}`,
  );
  await page.goto(`${base}/events/${event.cosrecordid}`);
  const data = page.getByRole("region", { name: "Event data" });
  await expect(data).toContainText("100000000000000000000");
  await expect(data).not.toContainText("the end");
  await expect(page.getByText("Only the first 50,000 of")).toBeVisible();
  // It scrolls, so it can take the focus.
  await tabTo(page, data);
  await tabTo(page, page.getByRole("button", { name: "Show all" }));
  await page.keyboard.press("Enter");
  await expect(data).toContainText("the end");
  await expect(data).toBeFocused();
  await expect(page.getByRole("button", { name: "Show all" })).toHaveCount(0);
});

test("a credential leads to the events it sent, and other filters keep it", async ({
  page,
}) => {
  const { org, sandbox, base } = shop("owner");
  const credential = api.addCredential(org, sandbox.id, "Leaked");
  await page.goto(`${base}/agent-credentials`);
  await page.getByRole("link", { name: "Events it sent" }).click();
  await expect(
    page.getByText(`Only events that the agent credential ${credential.id}`),
  ).toBeVisible();
  await page.getByLabel("Type").fill("order.created");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/type=order\.created/);
  await expect
    .poll(() =>
      Object.fromEntries(api.callsTo("listEvents").at(-1)?.query ?? []),
    )
    .toMatchObject({ credentialId: credential.id, type: "order.created" });
});
