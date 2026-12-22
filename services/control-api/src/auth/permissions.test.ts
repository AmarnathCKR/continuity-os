import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Role } from "../database-schema.ts";
import { hasPermission, type Permission } from "./permissions.ts";

/** The rows of the permission table in section 4 of an ADR, with its role columns. */
function matrix(file: string): { roles: Role[]; rows: string[][] } {
  const adr = readFileSync(
    new URL(`../../../../docs/adr/${file}`, import.meta.url),
    "utf8",
  );
  const section = adr.split("### 4. Permissions")[1]?.split("###")[0] ?? "";
  const [header = [], , ...rows] = section
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim().replaceAll("`", "")),
    );
  return { roles: header.slice(1) as Role[], rows };
}

function assertMatches(roles: Role[], rows: string[][]): void {
  assert.equal(roles.length, 6);
  for (const [permission, ...cells] of rows) {
    for (const [index, role] of roles.entries()) {
      assert.equal(
        hasPermission(role, permission as Permission),
        cells[index] === "yes",
        `${role} ${permission}`,
      );
    }
  }
}

test("the permission matrix matches ADR-0004", () => {
  const { roles, rows } = matrix("0004-tenant-isolation-and-api-routing.md");
  assert.equal(rows.length, 7);
  assertMatches(roles, rows);
});

// `events:read` arrives with the events API, Milestone 2 task 06.
const NOT_YET = new Set(["events:read"]);

test("the permissions ADR-0008 adds match it", () => {
  const { roles, rows } = matrix(
    "0008-agent-credentials-and-ingestion-security.md",
  );
  assert.deepEqual(
    rows.map(([permission]) => permission),
    ["credentials:manage", "events:read"],
  );
  assertMatches(
    roles,
    rows.filter(([permission = ""]) => !NOT_YET.has(permission)),
  );
  for (const role of roles)
    for (const permission of NOT_YET)
      assert.equal(hasPermission(role, permission as Permission), false);
});
