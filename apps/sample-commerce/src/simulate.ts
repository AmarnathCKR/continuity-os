import { setTimeout as delay } from "node:timers/promises";
import { ContinuityClient, type Outcome } from "@continuityos/sdk";
import { checkout } from "./checkout.ts";
import { startLossyProxy } from "./lossy-proxy.ts";

/** Far fewer events than the SDK's buffer holds. */
const CHECKOUTS_BETWEEN_FLUSHES = 100;

export interface Simulation {
  readonly events: number;
  readonly forwarded: number;
  readonly lost: number;
  readonly accepted: number;
  readonly duplicates: number;
  /** Different record IDs in the outcomes. */
  readonly records: number;
  readonly undelivered: readonly (Outcome & { delivered: false })[];
  /** One checkout's correlation ID, to look it up. */
  readonly exampleCorrelationId: string;
}

/** Sends the events of `checkouts` checkouts through a proxy that loses some of the gateway's answers. */
export async function simulate(options: {
  readonly url: string;
  readonly token: string;
  readonly checkouts: number;
  /** Between checkouts, so that they do not all share one request. */
  readonly paceMs?: number;
  readonly maxRetryAttempts?: number | undefined;
}): Promise<Simulation> {
  const { url, token, checkouts, paceMs = 50, maxRetryAttempts } = options;
  const proxy = await startLossyProxy(url);
  try {
    const client = new ContinuityClient({
      url: proxy.url,
      token,
      source: "/sample-commerce",
      // Each lost answer costs one short wait.
      retryBaseMs: 100,
      maxRetryAttempts,
    });
    const sending: Promise<Outcome>[] = [];
    let exampleCorrelationId = "";
    for (let n = 1; n <= checkouts; n++) {
      // The last event of a checkout happens up to three seconds after the first, and none in the future.
      const events = checkout(new Date(Date.now() - 3_000));
      exampleCorrelationId ||= events[0]?.correlationId ?? "";
      sending.push(...events.map((event) => client.send(event)));
      if (n % CHECKOUTS_BETWEEN_FLUSHES === 0) await client.flush();
      else await delay(paceMs);
    }
    // However long the gateway's rate limits take. The SDK's retries are limited, so this ends.
    await client.close({ timeoutMs: Number.POSITIVE_INFINITY });
    const outcomes = await Promise.all(sending);
    const delivered = outcomes.filter((outcome) => outcome.delivered);
    return {
      events: outcomes.length,
      forwarded: proxy.forwarded(),
      lost: proxy.lost(),
      accepted: delivered.filter(({ status }) => status === "accepted").length,
      duplicates: delivered.filter(({ status }) => status === "duplicate")
        .length,
      records: new Set(delivered.map(({ recordId }) => recordId)).size,
      undelivered: outcomes.filter((outcome) => !outcome.delivered),
      exampleCorrelationId,
    };
  } finally {
    await proxy.close();
  }
}

/** Whether every event was delivered, each as a record of its own, although answers were lost. */
export const succeeded = (result: Simulation): boolean =>
  result.undelivered.length === 0 &&
  result.records === result.events &&
  result.lost > 0 &&
  result.duplicates > 0;
