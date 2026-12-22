import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { replaceEnvFile, setEnvValue } from "../../../scripts/env-file.ts";
import { readRootEnv } from "../../../scripts/root-env.ts";
import { signIn } from "../integration-keycloak/sign-in.ts";

/**
 * Demo data for local development, created through the public API as the local users, so it obeys
 * the same permission, audit and idempotency rules as real use. Safe to run again: each step looks
 * for what exists and creates only what is missing.
 *
 *   alice: owner of Acme Retail      bob: engineer, joined by invitation      carol: not a member
 *
 * It also creates the agent credential that `make simulate` sends events with, and saves its token in .env,
 * unless .env has one already: the API shows a token only once.
 *
 * Needs `make api` running and `make keycloak-bootstrap` done.
 */
const AGENT_TOKEN = "SAMPLE_COMMERCE_AGENT_TOKEN";
const ENV_FILE = fileURLToPath(new URL("../../../.env", import.meta.url));
const { CONTROL_API_BASE_URL = "", CONSOLE_URL = "" } = readRootEnv([
  "CONTROL_API_BASE_URL",
  "CONSOLE_URL",
]);

interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
interface Named {
  id: string;
  name: string;
  slug?: string;
}

function client(accessToken: string) {
  return async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const response = await fetch(`${CONTROL_API_BASE_URL}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        ...(body !== undefined && {
          "content-type": "application/json",
          "idempotency-key": randomUUID(),
        }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const result = (await response.json().catch(() => ({}))) as {
      error?: { code: string; message: string };
    };
    if (!response.ok)
      throw new Error(
        `${method} ${path}: ${response.status} ${result.error?.code ?? ""} ${result.error?.message ?? ""}`,
      );
    return result as T;
  };
}

/** Every item of a paged list; seed data is small. */
async function all<T>(
  call: ReturnType<typeof client>,
  path: string,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const separator = path.includes("?") ? "&" : "?";
    const page: Page<T> = await call<Page<T>>(
      "GET",
      `${path}${separator}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

async function findOrCreate<T extends Named>(
  label: string,
  existing: T[],
  match: (item: T) => boolean,
  create: () => Promise<T>,
): Promise<T> {
  const found = existing.find(match);
  if (found) {
    console.log(`  kept     ${label}`);
    return found;
  }
  const created = await create();
  console.log(`  created  ${label}`);
  return created;
}

try {
  await fetch(`${CONTROL_API_BASE_URL}/health/ready`);
} catch {
  console.error(
    `The control API is not reachable at ${CONTROL_API_BASE_URL}. Start it with \`make api\`.`,
  );
  process.exit(1);
}

const alice = client((await signIn("alice")).access_token);
const bob = client((await signIn("bob")).access_token);
console.log("Seeding demo data as alice:");

const organization = await findOrCreate(
  "organization Acme Retail",
  await all<Named>(alice, "/me/organizations"),
  (item) => item.slug === "acme-retail",
  () =>
    alice<Named>("POST", "/organizations", {
      name: "Acme Retail",
      slug: "acme-retail",
    }),
);
const org = `/organizations/${organization.id}`;

// bob joins through an invitation, as a real second user would.
const members = await all<{ email: string | null }>(alice, `${org}/members`);
if (members.some((member) => member.email === "bob@example.test"))
  console.log("  kept     bob as a member");
else {
  const invitations = await all<{ id: string; email: string; status: string }>(
    alice,
    `${org}/members/invitations`,
  );
  // A pending invitation's link was shown once and is gone; replace it.
  for (const pending of invitations.filter(
    (item) => item.email === "bob@example.test" && item.status === "pending",
  ))
    await alice("POST", `${org}/members/invitations/${pending.id}/revoke`);
  const { token } = await alice<{ token: string }>(
    "POST",
    `${org}/members/invitations`,
    { email: "bob@example.test", role: "engineer" },
  );
  await bob("POST", "/invitations/accept", { token });
  console.log("  created  bob as an engineer, by invitation");
}

const project = await findOrCreate(
  "project Commerce",
  await all<Named>(alice, `${org}/projects`),
  (item) => item.slug === "commerce",
  () =>
    alice<Named>("POST", `${org}/projects`, {
      name: "Commerce",
      slug: "commerce",
      description: "The online shop: checkout, payments and inventory.",
    }),
);

const system = await findOrCreate(
  "system sample-commerce",
  await all<Named>(alice, `${org}/systems?projectId=${project.id}`),
  (item) => item.slug === "sample-commerce",
  () =>
    alice<Named>("POST", `${org}/systems`, {
      projectId: project.id,
      name: "Sample Commerce",
      slug: "sample-commerce",
      owner: "team-commerce",
      tags: ["tier-1", "demo"],
    }),
);

const environments = await all<Named>(
  alice,
  `${org}/environments?systemId=${system.id}`,
);
const environmentIds: string[] = [];
for (const kind of ["sandbox", "development"] as const) {
  const environment = await findOrCreate(
    `environment ${kind}`,
    environments,
    (item) => item.name === kind,
    () =>
      alice<Named>("POST", `${org}/environments`, {
        systemId: system.id,
        name: kind,
        kind,
        regionLabel: "local",
      }),
  );
  environmentIds.push(environment.id);
}

const services = await all<Named>(
  alice,
  `${org}/services?systemId=${system.id}`,
);
for (const [name, owner] of [
  ["checkout-api", "team-checkout"],
  ["payments-api", "team-payments"],
  ["inventory-api", "team-inventory"],
] as const)
  await findOrCreate(
    `service ${name}`,
    services,
    (item) => item.name === name,
    () =>
      alice<Named>("POST", `${org}/services`, {
        systemId: system.id,
        name,
        owner,
        tags: ["demo"],
        environmentIds,
      }),
  );

// Decided by the file alone, because that is where the token goes: a variable that the shell exports could be
// empty or old, and a token that is replaced is lost while its credential stays active.
try {
  const current = readFileSync(ENV_FILE, "utf8");
  // Checked before creating it, so that a token that cannot be saved is never made.
  setEnvValue(current, AGENT_TOKEN, "");
  if (parseEnv(current)[AGENT_TOKEN])
    console.log("  kept     agent credential in .env");
  else {
    const { token } = await alice<{ token: string }>(
      "POST",
      `${org}/agent-credentials`,
      { name: "Sample commerce simulator", environmentId: environmentIds[0] },
    );
    replaceEnvFile(
      ENV_FILE,
      setEnvValue(readFileSync(ENV_FILE, "utf8"), AGENT_TOKEN, token),
    );
    console.log(
      `  created  agent credential for sandbox, saved in .env as ${AGENT_TOKEN}`,
    );
  }
} catch (error) {
  console.error(
    `  failed   agent credential: ${error instanceof Error ? error.message : "unknown error"}`,
  );
  process.exit(1);
}
if (process.env[AGENT_TOKEN] !== undefined)
  console.log(
    `  note     ${AGENT_TOKEN} is also set in this shell, and make simulate uses that value instead of .env's`,
  );

console.log(
  `\nDone. Sign in as alice or bob at ${CONSOLE_URL}${org}; carol is not a member.`,
);
