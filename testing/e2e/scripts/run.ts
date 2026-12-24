import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

/**
 * Runs the journeys against a new database and new Kafka topics, so that they never touch the developer's own,
 * whatever .env says. services/control-api/scripts/with-test-database.ts starts this and drops the database.
 * Arguments go to Playwright, such as a file name.
 */
const root = fileURLToPath(new URL("../../../", import.meta.url));
const database = (name: string) => {
  const url = process.env[name];
  if (!url) throw new Error(`${name} is not set. Run \`make test-e2e\`.`);
  return url;
};
const run = `continuityos-e2e-${randomBytes(6).toString("hex")}`;
const topics = [`${run}-events`, `${run}-dead`] as const;
// The configuration refuses to start without these.
const env: NodeJS.ProcessEnv = {
  ...process.env,
  DATABASE_URL: database("TEST_APP_DATABASE_URL"),
  INGEST_DATABASE_URL: database("TEST_INGEST_DATABASE_URL"),
  RELAY_DATABASE_URL: database("TEST_RELAY_DATABASE_URL"),
  WORKER_DATABASE_URL: database("TEST_WORKER_DATABASE_URL"),
  KAFKA_TOPIC_EVENTS: topics[0],
  KAFKA_TOPIC_DEAD_LETTER: topics[1],
  KAFKA_CONSUMER_GROUP: run,
  // The relay and the worker say in their logs when they are ready.
  LOG_LEVEL: "info",
};
// The superuser's. No journey needs it.
delete env.TEST_ADMIN_DATABASE_URL;

const ended = (child: ChildProcess) =>
  new Promise<number>((resolve) => {
    child.once("error", () => resolve(1));
    child.once("exit", (status) => resolve(status ?? 1));
  });

/** Runs a shell script in the Kafka container, with Kafka's tools in the current directory. */
const kafka = async (script: string) => {
  const compose =
    "compose --env-file .env -f infrastructure/compose/compose.yaml --profile events";
  const exec =
    "exec -T -e KAFKA_HEAP_OPTS=-Xmx128m -w /opt/kafka/bin kafka sh -ec";
  const child = spawn(
    "docker",
    [
      ...compose.split(" "),
      ...exec.split(" "),
      `at="--bootstrap-server kafka:19092"\n${script}`,
    ],
    { cwd: root, stdio: ["ignore", "ignore", "inherit"], detached: true },
  );
  return (await ended(child)) === 0;
};

// Every child is in a process group of its own, so Ctrl-C reaches only this program, which then stops the tests and
// cleans up. Playwright stops its servers on one SIGINT; a second one, or any other signal, would leave them running.
let stopped = false;
let tests: ChildProcess | undefined;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    if (!stopped) tests?.kill("SIGINT");
    stopped = true;
  });

let code = 1;
const created = await kafka(
  `./kafka-topics.sh $at --create --topic ${topics[0]} --partitions 3
   ./kafka-topics.sh $at --create --topic ${topics[1]} --partitions 1`,
);
if (!created) console.error("Kafka did not answer. Run `make events-up`.");
else if (!stopped) {
  tests = spawn("playwright", ["test", ...process.argv.slice(2)], {
    env,
    stdio: "inherit",
    detached: true,
  });
  code = await ended(tests);
}
const removed = await kafka(
  `./kafka-topics.sh $at --delete --if-exists --topic ${topics[0]}
   ./kafka-topics.sh $at --delete --if-exists --topic ${topics[1]}
   ./kafka-consumer-groups.sh $at --delete --group ${run} || true`,
);
if (created && !removed)
  console.error(`The topics of ${run} are left behind in Kafka.`);
process.exit(stopped ? 1 : code);
