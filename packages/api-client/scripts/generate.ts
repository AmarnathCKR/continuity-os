import { readFileSync, writeFileSync } from "node:fs";
import openapiTS, { astToString, type OpenAPI3 } from "openapi-typescript";

/**
 * Generates the API types and the table of operations from docs/api/openapi.json (ADR-0003). With
 * --check, fails instead if a committed file is out of date, so the console cannot drift from the API.
 */
interface Document {
  paths: Record<string, Record<string, { operationId?: string }>>;
}

const source = new URL("../../../docs/api/openapi.json", import.meta.url);
const raw: unknown = JSON.parse(readFileSync(source, "utf8"));
const document = raw as Document;
const header =
  "// Generated from docs/api/openapi.json by `make openapi`. Do not edit.\n\n";

/** Keys of a path item that are operations; others, such as `parameters`, are not. */
const METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

const operations: Record<string, { method: string; path: string }> = {};
for (const [path, item] of Object.entries(document.paths))
  for (const [method, operation] of Object.entries(item)) {
    if (!METHODS.has(method)) continue;
    if (!operation.operationId)
      throw new Error(`${method.toUpperCase()} ${path} has no operationId`);
    operations[operation.operationId] = { method: method.toUpperCase(), path };
  }

const files = {
  "src/schema.generated.ts":
    header +
    astToString(
      await openapiTS(raw as OpenAPI3, {
        exportType: true,
      }),
    ),
  "src/operations.generated.ts": `${header}/** Method and path of every API operation, by operationId. */
export const OPERATIONS = ${JSON.stringify(operations, null, 2)} as const;
`,
};

const check = process.argv.includes("--check");
let stale = false;
for (const [name, content] of Object.entries(files)) {
  const target = new URL(`../${name}`, import.meta.url);
  if (!check) writeFileSync(target, content);
  else if (readFileSync(target, "utf8") !== content) {
    console.error(
      `packages/api-client/${name} is out of date. Run "make openapi".`,
    );
    stale = true;
  }
}
if (stale) process.exit(1);
console.log(
  check ? "API client files are up to date." : "Wrote the API client files.",
);
