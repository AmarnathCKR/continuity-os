import type { Organization, RequestBody } from "@continuityos/api-client";

type Role = Organization["role"];
type Kind = RequestBody<"createEnvironment">["kind"];

/**
 * Roles that may register projects, systems, environments and services: `registry:write` in
 * ADR-0004, section 4. Only decides what the console offers; the API decides what is allowed.
 */
const REGISTRY_WRITERS: readonly Role[] = ["owner", "admin"];

export const canWriteRegistry = (role: Role): boolean =>
  REGISTRY_WRITERS.includes(role);

/** Environment kinds the API accepts. `production` is not one of them in Milestone 1. */
export const ENVIRONMENT_KINDS = [
  "sandbox",
  "development",
  "test",
  "staging",
] as const satisfies readonly Kind[];

// Fails to compile if the API gains a kind that the list above lacks.
type MissingKind = Exclude<Kind, (typeof ENVIRONMENT_KINDS)[number]>;
export const kindsComplete: [MissingKind] extends [never] ? true : never = true;

/** A slug suggested from a name: lowercase letters and digits joined by single hyphens. */
export function suggestSlug(name: string, maxLength = 63): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, "");
}

/** Splits "a, b c" into ["a", "b", "c"], dropping empty and repeated entries. */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}
