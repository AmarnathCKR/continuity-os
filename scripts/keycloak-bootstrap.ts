import { readFileSync } from "node:fs";
import { parseEnv } from "./policy.ts";

// Keycloak imports the realm file only when the realm does not exist. This applies the file's settings
// to an existing realm and creates the local test users. Safe to repeat; it deletes nothing.

const REALM_FILE = "infrastructure/compose/keycloak/continuityos-realm.json";
const TEST_USERS = ["alice", "bob", "carol"];

process.chdir(new URL("..", import.meta.url).pathname);
const env = parseEnv(readFileSync(".env", "utf8"));
const setting = (name: string): string => {
  const value = env.get(name);
  if (!value) fail(`${name} is not set. Run \`make setup\`.`);
  return value;
};

const origin = new URL(setting("OIDC_ISSUER_URL")).origin;
// Known test users and passwords must never be created on a shared server.
if (
  setting("APP_ENV") !== "local" ||
  !["localhost", "127.0.0.1"].includes(new URL(origin).hostname)
) {
  fail("This command is for a local Keycloak only.");
}

interface Client {
  id?: string;
  clientId: string;
}
interface Realm {
  realm: string;
  clients: Client[];
}
const realmFile = readFileSync(REALM_FILE, "utf8").replaceAll(
  /\$\{(\w+)\}/g,
  (_match, name: string) => setting(name),
);
const { clients, ...realm } = JSON.parse(realmFile) as Realm;

const signIn = await fetch(
  `${origin}/realms/master/protocol/openid-connect/token`,
  {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "admin-cli",
      username: setting("KEYCLOAK_ADMIN_USER"),
      password: setting("KEYCLOAK_ADMIN_PASSWORD"),
    }),
  },
);
if (!signIn.ok) fail(`Keycloak administrator sign-in: HTTP ${signIn.status}`);
const { access_token: token } = (await signIn.json()) as {
  access_token: string;
};

await request("PUT", "", realm);

for (const client of clients) {
  const [existing] = await request<Client[]>(
    "GET",
    `/clients?clientId=${encodeURIComponent(client.clientId)}`,
  );
  if (existing)
    await request("PUT", `/clients/${existing.id}`, { ...existing, ...client });
  else await request("POST", "/clients", client);
}

for (const username of TEST_USERS) {
  const user = {
    username,
    enabled: true,
    email: `${username}@example.test`,
    emailVerified: true,
    firstName: username.charAt(0).toUpperCase() + username.slice(1),
    lastName: "Example",
  };
  const find = () =>
    request<{ id: string }[]>("GET", `/users?username=${username}&exact=true`);
  let [existing] = await find();
  if (!existing) {
    await request("POST", "/users", user);
    [existing] = await find();
  }
  await request("PUT", `/users/${existing?.id}/reset-password`, {
    type: "password",
    value: setting("DEV_USER_PASSWORD"),
    temporary: false,
  });
}
console.log(
  `Realm ${realm.realm} is up to date. Test users: ${TEST_USERS.join(", ")} (DEV_USER_PASSWORD in .env).`,
);

async function request<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(
    `${origin}/admin/realms/${encodeURIComponent(realm.realm)}${path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    },
  );
  // Reports no response body, because it could repeat a submitted secret.
  if (!response.ok)
    fail(`Keycloak ${method} ${path || "/"}: HTTP ${response.status}`);
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
