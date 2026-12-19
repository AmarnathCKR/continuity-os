import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OPERATIONS, operationUrl } from "./index.ts";

test("every documented operation is in the table", () => {
  const document = JSON.parse(
    readFileSync(
      new URL("../../../docs/api/openapi.json", import.meta.url),
      "utf8",
    ),
  ) as { paths: Record<string, Record<string, unknown>> };
  const methods = new Set(["get", "put", "post", "delete", "patch"]);
  const documented = Object.values(document.paths).reduce(
    (count, item) =>
      count + Object.keys(item).filter((key) => methods.has(key)).length,
    0,
  );
  assert.equal(Object.keys(OPERATIONS).length, documented);
});

test("fills in path parameters and leaves out undefined query values", () => {
  assert.equal(
    operationUrl(
      "listSystems",
      { organizationId: "org-1" },
      { projectId: "p-1", cursor: undefined, limit: 50 },
    ),
    "/api/v1/organizations/org-1/systems?projectId=p-1&limit=50",
  );
  assert.equal(operationUrl("getCurrentUser"), "/api/v1/me");
});

test("a path parameter cannot add path segments or a query", () => {
  assert.equal(
    operationUrl("getProject", {
      organizationId: "../../me",
      projectId: "x?y#z",
    }),
    "/api/v1/organizations/..%2F..%2Fme/projects/x%3Fy%23z",
  );
});

test("a missing path parameter is an error, not an empty segment", () => {
  assert.throws(() => operationUrl("getProject", { organizationId: "o" }), {
    message: "Missing path parameter projectId",
  });
});
