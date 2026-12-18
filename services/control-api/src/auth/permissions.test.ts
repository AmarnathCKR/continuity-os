import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Role } from "../database-schema.ts";
import { hasPermission, type Permission } from "./permissions.ts";

test("the permission matrix matches ADR-0004", () => {
  const adr = readFileSync(
    new URL(
      "../../../../docs/adr/0004-tenant-isolation-and-api-routing.md",
      import.meta.url,
    ),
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
  const roles = header.slice(1) as Role[];
  assert.equal(roles.length, 6);
  assert.equal(rows.length, 7);
  for (const [permission, ...cells] of rows) {
    for (const [index, role] of roles.entries()) {
      assert.equal(
        hasPermission(role, permission as Permission),
        cells[index] === "yes",
        `${role} ${permission}`,
      );
    }
  }
});
