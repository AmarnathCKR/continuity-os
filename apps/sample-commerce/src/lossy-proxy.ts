import http from "node:http";
import type { AddressInfo } from "node:net";

/** One of this many answers that report stored events is lost, starting with the first. */
const LOSE_ONE_IN = 3;
const ROUTE = "/ingest/v1/events";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface LossyProxy {
  readonly url: string;
  /** Requests the gateway answered. */
  readonly forwarded: () => number;
  /** Answers thrown away, each after the gateway had committed the request's events. */
  readonly lost: () => number;
  close(): Promise<void>;
}

/**
 * A proxy on this machine that forwards each request to the gateway and loses some answers, as a network can:
 * the producer sees a closed connection and cannot know whether its events were stored. It never loses two
 * answers in a row, so one retry is always enough. For demonstrations and tests only.
 */
export async function startLossyProxy(target: string): Promise<LossyProxy> {
  const gateway = new URL(target);
  // It forwards the agent token over plain HTTP, so the gateway must be on this machine as well.
  if (gateway.protocol !== "http:" || !LOOPBACK.has(gateway.hostname))
    throw new TypeError(
      "the gateway must be an http:// address of this machine",
    );
  // Built once: a request target can name a host of its own, which must never be used.
  const destination = new URL(ROUTE, gateway);
  // Its own agent, so that no proxy from the environment is used.
  const agent = new http.Agent({ keepAlive: true });
  let forwarded = 0;
  let stored = 0;
  let lost = 0;

  const server = http.createServer((request, response) => {
    if (request.method !== "POST" || request.url !== ROUTE) {
      response.writeHead(404, { connection: "close" }).end();
      return;
    }
    const { authorization = "", "content-type": type = "" } = request.headers;
    const { "content-length": length } = request.headers;
    const outgoing = http.request(
      destination,
      {
        method: "POST",
        agent,
        headers: {
          authorization,
          "content-type": type,
          ...(length !== undefined && { "content-length": length }),
        },
      },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => chunks.push(chunk));
        // Broken off by the gateway itself.
        answer.on("error", () => response.destroy());
        // The whole answer has arrived, so the gateway has committed.
        answer.on("end", () => {
          forwarded++;
          if (answer.statusCode === 200 && stored++ % LOSE_ONE_IN === 0) {
            lost++;
            response.destroy();
            return;
          }
          const { "retry-after": retryAfter } = answer.headers;
          response.writeHead(answer.statusCode ?? 502, {
            "content-type": "application/json; charset=utf-8",
            ...(retryAfter !== undefined && { "retry-after": retryAfter }),
          });
          response.end(Buffer.concat(chunks));
        });
      },
    );
    // Such as a gateway that is not running: the producer sees the same.
    outgoing.on("error", () => response.destroy());
    request.pipe(outgoing);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    forwarded: () => forwarded,
    lost: () => lost,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        agent.destroy();
      }),
  };
}
