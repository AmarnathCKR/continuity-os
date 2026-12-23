import type { QueryParams } from "@continuityos/api-client";

/** The filters of the event list, by the API's own names. They live in the address, so that a link keeps them. */
const NAMES = [
  "environmentId",
  "type",
  "correlationId",
  "credentialId",
  "from",
  "to",
] as const satisfies readonly (keyof QueryParams<"listEvents">)[];

export type EventFilters = Partial<Record<(typeof NAMES)[number], string>>;

/** Reads the filters from an address or a submitted form. Empty ones are left out; the API checks the rest. */
export function readFilters(source: {
  get(name: string): unknown;
}): EventFilters {
  const filters: EventFilters = {};
  for (const name of NAMES) {
    const value = source.get(name);
    if (typeof value === "string" && value !== "") filters[name] = value;
  }
  return filters;
}

const search = (values: Record<string, string>) => {
  const text = new URLSearchParams(values).toString();
  return text ? `?${text}` : "";
};

/** The address of the event list with these filters. */
export const eventsPath = (
  organizationId: string,
  filters: EventFilters = {},
): string => `/organizations/${organizationId}/events${search(filters)}`;

export const eventPath = (organizationId: string, recordId: string): string =>
  `/organizations/${organizationId}/events/${encodeURIComponent(recordId)}`;

/** The address of a correlation's timeline. Its ID is the producer's text, unique only in an environment. */
export const timelinePath = (
  organizationId: string,
  environmentId: string,
  correlationId: string,
): string =>
  `/organizations/${organizationId}/correlations/timeline${search({ environmentId, correlationId })}`;

/** A time field's value, which has no time zone, as the API's UTC time. */
export function localToUtc(value: string): string {
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? "" : time.toISOString();
}

/**
 * The time to filter by after a form was submitted. A field shows no seconds, so if it was left alone, what
 * the address said stays.
 */
export const submittedTime = (
  value: string,
  before: string | undefined,
): string =>
  before !== undefined && value === utcToLocal(before)
    ? before
    : localToUtc(value);

/** The API's UTC time as a time field's value in the reader's time zone, or "" if it is not a time. */
export function utcToLocal(value: string | undefined): string {
  const time = new Date(value ?? "");
  if (Number.isNaN(time.getTime())) return "";
  const local = new Date(time.getTime() - time.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}
