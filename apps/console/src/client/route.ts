import { useParams } from "next/navigation";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A UUID from the address, or null if the segment is missing or malformed. */
export function useIdParam(name: string): string | null {
  const value = useParams<Record<string, string>>()[name];
  // Lowercase, so that cache keys match the IDs the API returns.
  return typeof value === "string" && UUID.test(value)
    ? value.toLowerCase()
    : null;
}

/** The organization in an address such as /organizations/{id}/..., or null. */
export function organizationInPath(pathname: string): string | null {
  const segment = /^\/organizations\/([^/]+)/.exec(pathname)?.[1];
  return segment && UUID.test(segment) ? segment.toLowerCase() : null;
}
