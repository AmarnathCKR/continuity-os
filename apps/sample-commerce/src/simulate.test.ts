import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateRequest } from "@continuityos/event-schema";
import { startLossyProxy } from "./lossy-proxy.ts";
import { simulate, succeeded } from "./simulate.ts";

const TOKEN = `cos_agent_${"a".repeat(43)}`;
const uuid = (n: number) =>
  `0194f1a2-0000-7000-8000-${`${n}`.padStart(12, "0")}`;

/** A gateway in memory with the real validator. `intercept` may answer a request instead of it. */
async function gateway(
  t: TestContext,
  intercept: (response: ServerResponse, n: number) => boolean = () => false,
) {
  const stored = new Map<string, string>();
  const bodies: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      bodies.push(body.toString());
      if (intercept(response, bodies.length)) return;
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        response.writeHead(401).end('{"error":{"code":"UNAUTHENTICATED"}}');
        return;
      }
      const result = validateRequest(body, {
        scope: {
          tenantId: uuid(1),
          projectId: uuid(2),
          systemId: uuid(3),
          environmentId: uuid(4),
          serviceId: null,
          linkedServiceIds: [],
        },
        receivedAt: new Date(),
      });
      assert.ok(result.ok);
      const items = result.events.map((item) => {
        assert.equal(item.status, "valid", JSON.stringify(item));
        if (item.status !== "valid") return item;
        assert.equal(item.event.clockSkew, false);
        const { id } = item.event;
        const status = stored.has(id) ? "duplicate" : "accepted";
        if (!stored.has(id)) stored.set(id, uuid(stored.size));
        return {
          index: item.index,
          eventId: id,
          status,
          recordId: stored.get(id),
        };
      });
      response.end(JSON.stringify({ items }));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stored,
    bodies,
  };
}

test("every event is stored once, although answers are lost", async (t) => {
  const { url, stored, bodies } = await gateway(t);
  const result = await simulate({
    url,
    token: TOKEN,
    checkouts: 10,
    paceMs: 40,
  });
  assert.equal(result.events, 30);
  assert.equal(stored.size, 30);
  assert.equal(result.records, 30);
  assert.deepEqual(result.undelivered, []);
  assert.equal(result.accepted + result.duplicates, 30);
  assert.ok(result.lost > 0 && result.duplicates > 0 && result.accepted > 0);
  // Each lost answer caused exactly one more request.
  assert.equal(result.forwarded, bodies.length);
  assert.equal(new Set(bodies).size, bodies.length - result.lost);
  assert.equal(succeeded(result), true);
});

test("a run that shows nothing, or loses an event, does not succeed", () => {
  const good = {
    events: 3,
    forwarded: 2,
    lost: 1,
    accepted: 0,
    duplicates: 3,
    records: 3,
    undelivered: [],
    exampleCorrelationId: "c",
  };
  assert.equal(succeeded(good), true);
  for (const change of [
    { lost: 0 },
    { duplicates: 0 },
    { records: 2 },
    {
      undelivered: [
        {
          delivered: false,
          status: "failed",
          eventId: "e",
          reason: "network",
        } as const,
      ],
    },
  ])
    assert.equal(
      succeeded({ ...good, ...change }),
      false,
      JSON.stringify(change),
    );
});

test("a rate limit passes through the proxy, with its Retry-After", async (t) => {
  const { url, stored } = await gateway(t, (response, n) => {
    if (n !== 1) return false;
    response.writeHead(429, { "retry-after": "1" }).end();
    return true;
  });
  const start = performance.now();
  const result = await simulate({ url, token: TOKEN, checkouts: 1 });
  assert.ok(performance.now() - start >= 990);
  assert.equal(stored.size, 3);
  assert.equal(succeeded(result), true);
});

test("the proxy forwards one route, to the gateway only", async (t) => {
  const { url, bodies } = await gateway(t);
  const other = await gateway(t);
  const proxy = await startLossyProxy(url);
  t.after(() => proxy.close());
  const { host, port } = new URL(proxy.url);
  const send = (target: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), "127.0.0.1", () =>
        socket.end(
          `POST ${target} HTTP/1.1\r\nhost: ${host}\r\ncontent-length: 0\r\n\r\n`,
        ),
      );
      let answer = "";
      socket.on("data", (chunk) => {
        answer += chunk;
      });
      socket.on("end", () => resolve(answer));
      socket.on("error", reject);
    });
  const foreign = new URL(other.url).host;
  for (const target of [
    `http://${foreign}/ingest/v1/events`,
    `//${foreign}/ingest/v1/events`,
    "//",
    "https://127.0.0.1/",
    "/health/live",
  ])
    assert.match(await send(target), /^HTTP\/1\.1 404 /, target);
  assert.deepEqual([bodies.length, other.bodies.length], [0, 0]);
});

test("the proxy forwards the token only to this machine", async () => {
  for (const url of [
    "http://10.0.0.1",
    "https://127.0.0.1",
    "http://localhost.example.test",
    "http://127.0.0.1.example.test",
  ])
    await assert.rejects(startLossyProxy(url), TypeError, url);
});

const run = (env: Record<string, string>, ...args: string[]) =>
  new Promise<{ code: number; output: string }>((resolve) => {
    execFile(
      process.execPath,
      [fileURLToPath(new URL("./main.ts", import.meta.url)), ...args],
      // Set even when empty, so that nothing is read from a developer's .env.
      {
        env: {
          PATH: process.env.PATH,
          SAMPLE_COMMERCE_INGEST_URL: "",
          SAMPLE_COMMERCE_AGENT_TOKEN: "",
          INGEST_MAX_RETRY_ATTEMPTS: "1",
          ...env,
        },
      },
      (error, stdout, stderr) =>
        resolve({
          code: error ? Number(error.code) : 0,
          output: stdout + stderr,
        }),
    );
  });

test("the command reports the result, and says what to do when it cannot work", async (t) => {
  const { url } = await gateway(t);
  const env = {
    SAMPLE_COMMERCE_INGEST_URL: url,
    SAMPLE_COMMERCE_AGENT_TOKEN: TOKEN,
  };
  const good = await run(env, "2");
  assert.equal(good.code, 0, good.output);
  assert.match(good.output, /events sent +6\n/);
  assert.match(good.output, /different records +6\n/);

  for (const [settings, args, expected] of [
    [{ ...env, SAMPLE_COMMERCE_AGENT_TOKEN: "" }, ["1"], /make seed/],
    [{ ...env, SAMPLE_COMMERCE_INGEST_URL: "" }, ["1"], /make setup/],
    [
      { ...env, SAMPLE_COMMERCE_INGEST_URL: "http://127.0.0.1:1" },
      ["1"],
      /make gateway/,
    ],
    [
      { ...env, SAMPLE_COMMERCE_INGEST_URL: "http://10.0.0.1" },
      ["1"],
      /address of this machine/,
    ],
    [
      { ...env, SAMPLE_COMMERCE_AGENT_TOKEN: TOKEN.replace("aaa", "bbb") },
      ["1"],
      /refused the token/,
    ],
    [
      { ...env, SAMPLE_COMMERCE_AGENT_TOKEN: "secret-but-wrong" },
      ["1"],
      /not an agent token/,
    ],
    [
      { ...env, INGEST_MAX_RETRY_ATTEMPTS: "junk" },
      ["1"],
      /INGEST_MAX_RETRY_ATTEMPTS/,
    ],
    [env, ["0"], /from 1 to 1000/],
    [env, ["1001"], /from 1 to 1000/],
    [env, ["many"], /from 1 to 1000/],
  ] as [Record<string, string>, string[], RegExp][]) {
    const { code, output } = await run(settings, ...args);
    assert.equal(code, 1, output);
    assert.match(output, expected);
    for (const secret of [TOKEN.slice(12), "secret-but-wrong"])
      assert.equal(output.includes(secret), false);
  }
});
