# api-client

Types and a table of operations generated from the control API's
[OpenAPI document](../../docs/api/openapi.json), as decided in
[ADR-0003](../../docs/adr/0003-control-api-technology-stack.md). The console uses them, so a change to
the API that the console does not follow fails its type check.

_Status: generated types, the operation table and `operationUrl` exist. The console's fetch wrapper,
which adds the CSRF token and idempotency key, is in `apps/console/src/client/api.ts`._

## Commands

Run from the repository root.

| Command | Purpose |
|---|---|
| `make openapi` | Regenerate `openapi.json`, then the files here |
| `make check` | Fails if a generated file is out of date |

## Files

| File | Purpose |
|---|---|
| `src/schema.generated.ts` | Types of every path, operation and schema. Generated; do not edit |
| `src/operations.generated.ts` | Method and path of each operation, by `operationId`. Generated |
| `src/index.ts` | Named types (`Project`, `System`…), request and response types by operation, and `operationUrl` |
| `scripts/generate.ts` | Writes both generated files, or checks them with `--check` |

`openapi-typescript` 7.13.0 needs TypeScript 5, so TypeScript 5.9.3 is installed here for the generator
only. Type checks use the repository's TypeScript 7.
