import { OPERATIONS } from "./operations.generated.ts";
import type { components, operations } from "./schema.generated.ts";

export type { components, operations, paths } from "./schema.generated.ts";
export { OPERATIONS };

export type Schemas = components["schemas"];
export type Organization = Schemas["Organization"];
export type Project = Schemas["Project"];
export type System = Schemas["System"];
export type Environment = Schemas["Environment"];
export type Service = Schemas["Service"];
export type Member = Schemas["Member"];
export type Invitation = Schemas["Invitation"];
export type AgentCredential = Schemas["AgentCredential"];
export type ListedEvent = Schemas["ListedEvent"];
export type Correlation = Schemas["Correlation"];
/** The `error` object of the standard error response. */
export type ApiErrorBody = Schemas["ErrorEnvelope"]["error"];

export type OperationId = keyof operations;

type JsonContent<T> = T extends { content: { "application/json": infer B } }
  ? B
  : never;

/** The path parameters of an operation, or `never` if it has none. */
export type PathParams<Id extends OperationId> = Exclude<
  operations[Id]["parameters"]["path"],
  undefined
>;
/** The query parameters of an operation. */
export type QueryParams<Id extends OperationId> = NonNullable<
  operations[Id]["parameters"]["query"]
>;
/** The JSON body an operation accepts, or `never` if it takes none. */
export type RequestBody<Id extends OperationId> = JsonContent<
  operations[Id]["requestBody"]
>;
/** The body of an operation's success response (200 or 201). */
export type SuccessBody<Id extends OperationId> =
  operations[Id]["responses"] extends { 200: infer R }
    ? JsonContent<R>
    : operations[Id]["responses"] extends { 201: infer R }
      ? JsonContent<R>
      : never;

/**
 * The address of an operation, relative to the console's origin. Path parameters are encoded, so a
 * value cannot add path segments, and query parameters that are undefined are left out.
 */
export function operationUrl(
  id: OperationId,
  path: Readonly<Record<string, string>> = {},
  query: Readonly<Record<string, string | number | undefined>> = {},
): string {
  const template: string = OPERATIONS[id].path;
  const resolved = template.replaceAll(/\{(\w+)\}/g, (_, name: string) => {
    const value = path[name];
    if (value === undefined) throw new Error(`Missing path parameter ${name}`);
    return encodeURIComponent(value);
  });
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query))
    if (value !== undefined) search.set(name, String(value));
  const text = search.toString();
  return text ? `${resolved}?${text}` : resolved;
}
