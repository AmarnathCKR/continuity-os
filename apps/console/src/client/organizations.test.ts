import { QueryClient } from "@tanstack/react-query";
import { expect, test } from "vitest";
import {
  forgetEverything,
  forgetOnUserChange,
  leaveOrganization,
} from "./organizations.ts";
import { keys } from "./query-keys.ts";

const A = "0193d5f0-0000-7abc-8def-00000000000a";
const B = "0193d5f0-0000-7abc-8def-00000000000b";

test("every organization's cache key starts with that organization", () => {
  const all = [
    keys.organization(A),
    keys.organizationDetails(A),
    keys.projects(A),
    keys.project(A, "p"),
    keys.systems(A, "p"),
    keys.system(A, "s"),
    keys.environments(A, "s"),
    keys.services(A, "s"),
    keys.members(A),
    keys.invitations(A),
  ];
  for (const key of all) expect(key.slice(0, 2)).toEqual(["organizations", A]);
  expect(new Set(all.map((key) => JSON.stringify(key))).size).toBe(all.length);
});

test("leaving an organization aborts its requests and removes its data, and only its data", async () => {
  const client = new QueryClient();
  client.setQueryData(keys.projects(A), { items: ["a-project"] });
  client.setQueryData(keys.projects(B), { items: ["b-project"] });
  client.setQueryData(keys.myOrganizations, { items: [] });

  let aborted = false;
  const inFlight = client
    .fetchQuery({
      queryKey: keys.system(A, "s"),
      queryFn: ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason);
          }),
        ),
    })
    .catch(() => "cancelled");

  await leaveOrganization(client, A);

  expect(aborted).toBe(true);
  expect(await inFlight).toBe("cancelled");
  expect(
    client.getQueryCache().findAll({ queryKey: ["organizations", A] }),
  ).toHaveLength(0);
  expect(client.getQueryData(keys.projects(B))).toEqual({
    items: ["b-project"],
  });
  expect(client.getQueryData(keys.myOrganizations)).toEqual({ items: [] });
});

test("when the session ends, everything except the session itself is forgotten", () => {
  const client = new QueryClient();
  client.setQueryData(keys.session, { signedIn: false });
  client.setQueryData(keys.projects(A), { items: [] });
  client.setQueryData(keys.myOrganizations, { items: [] });
  forgetEverything(client);
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
  ).toEqual([keys.session]);
});

test("leaving an organization also drops finished changes, which hold what they created", async () => {
  const client = new QueryClient();
  await client
    .getMutationCache()
    .build(client, { mutationFn: async () => ({ name: "secret" }) })
    .execute(undefined);
  expect(client.getMutationCache().getAll()).toHaveLength(1);
  await leaveOrganization(client, A);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
});

test("a different user in the session makes the browser forget everything", () => {
  const client = new QueryClient();
  const stop = forgetOnUserChange(client);
  const alice = {
    signedIn: true,
    user: { name: "Alice", email: "alice@example.test" },
  };
  client.setQueryData(keys.session, alice);
  client.setQueryData(keys.projects(A), { items: ["a"] });
  // The same user again, as after a refetch, keeps the data.
  client.setQueryData(keys.session, { ...alice });
  expect(client.getQueryData(keys.projects(A))).toBeDefined();

  client.setQueryData(keys.session, {
    signedIn: true,
    user: { name: "Bob", email: "bob@example.test" },
  });
  expect(client.getQueryData(keys.projects(A))).toBeUndefined();
  stop();
});
