import { readRootEnv } from "../../../scripts/root-env.ts";
import { type Simulation, simulate, succeeded } from "./simulate.ts";

const MAX_CHECKOUTS = 1_000;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** What to do about events that were not delivered. */
function advice({ undelivered }: Simulation): string {
  const [first] = undelivered;
  if (first?.status === "rejected")
    return `The gateway rejected an event: ${first.code} at ${first.path}.`;
  if (first?.reason === "network")
    return "The gateway did not answer. Is `make gateway` running?";
  if (first?.httpStatus === 401)
    return "The gateway refused the token: it was revoked, has expired or belongs to deleted data. Empty SAMPLE_COMMERCE_AGENT_TOKEN in .env, then run `make seed`.";
  return `The events failed: ${first?.reason ?? "unknown"} ${first?.httpStatus ?? ""} ${first?.code ?? ""}`.trim();
}

const count = process.argv[2] ?? "20";
const checkouts = /^\d{1,4}$/.test(count) ? Number(count) : 0;
if (checkouts < 1 || checkouts > MAX_CHECKOUTS)
  fail(`The number of checkouts must be from 1 to ${MAX_CHECKOUTS}.`);

const {
  SAMPLE_COMMERCE_INGEST_URL: url = "",
  SAMPLE_COMMERCE_AGENT_TOKEN: token = "",
  INGEST_MAX_RETRY_ATTEMPTS: retries,
} = readRootEnv([
  "SAMPLE_COMMERCE_INGEST_URL",
  "SAMPLE_COMMERCE_AGENT_TOKEN",
  "INGEST_MAX_RETRY_ATTEMPTS",
]);
if (url === "")
  fail("SAMPLE_COMMERCE_INGEST_URL is not set. Run `make setup`.");
if (token === "")
  fail(
    "SAMPLE_COMMERCE_AGENT_TOKEN is not set. Run `make seed`, which creates an agent credential and saves its token in .env.",
  );

console.log(
  `Sending ${checkouts} checkouts to ${url} through a proxy that loses some answers…`,
);
// The gateway counts events that are sent again too: about 4.5 for each checkout. It lets 600 through at once, then
// 10 a second.
const waitSeconds = (checkouts * 4.5 - 600) / 10;
if (waitSeconds > 10)
  console.log(
    `This takes about ${Math.ceil(waitSeconds / 60)} min: the gateway accepts 600 events a minute from one credential by default.`,
  );
const result = await simulate({
  url,
  token,
  checkouts,
  // The SDK refuses a value that is not a number, and names the setting.
  maxRetryAttempts:
    retries === undefined
      ? undefined
      : /^\d+$/.test(retries)
        ? Number(retries)
        : Number.NaN,
}).catch((error) =>
  // A TypeError names a setting that cannot work, never its value.
  fail(error instanceof Error ? error.message : "The simulation failed."),
);
console.log(`
  events sent         ${result.events}
  requests answered   ${result.forwarded}
  answers lost        ${result.lost}, after the gateway had stored the events
  accepted            ${result.accepted}
  duplicate           ${result.duplicates}, stored already by a request whose answer was lost
  not delivered       ${result.undelivered.length}
  different records   ${result.records}
`);
if (result.undelivered.length > 0) fail(advice(result));
if (!succeeded(result))
  fail("The run did not show what it should: see the numbers above.");
console.log(
  `Each event has one record, despite the lost answers. One checkout: ${result.exampleCorrelationId}`,
);
