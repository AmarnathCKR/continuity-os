import { expect, test } from "vitest";
import { canWriteRegistry, parseTags, suggestSlug } from "./registry.ts";

test.each([
  ["Sample Commerce", "sample-commerce"],
  ["  Café  Ünïcode!! ", "cafe-unicode"],
  ["---", ""],
  ["a".repeat(70), "a".repeat(63)],
])("suggests a slug for %j", (name, slug) => {
  expect(suggestSlug(name)).toBe(slug);
});

test("tags are split on commas and spaces, once each", () => {
  expect(parseTags(" team:payments, tier-1  team:payments ,")).toEqual([
    "team:payments",
    "tier-1",
  ]);
});

test("only owners and admins are offered registry changes", () => {
  expect(
    (
      ["owner", "admin", "operator", "engineer", "viewer", "auditor"] as const
    ).filter(canWriteRegistry),
  ).toEqual(["owner", "admin"]);
});
