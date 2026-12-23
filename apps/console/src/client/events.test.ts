import { expect, test } from "vitest";
import {
  eventsPath,
  localToUtc,
  readFilters,
  submittedTime,
  timelinePath,
  utcToLocal,
} from "./events.ts";

test("filters survive the way through an address, whatever a producer put in them", () => {
  const filters = {
    correlationId: "a&b=c#d%20?é😀/../",
    type: "order.created",
  };
  const url = new URL(eventsPath("org", filters), "http://localhost");
  expect(url.pathname).toBe("/organizations/org/events");
  expect(readFilters(url.searchParams)).toEqual(filters);

  const timeline = new URL(
    timelinePath("org", "env", filters.correlationId),
    "http://localhost",
  );
  expect(timeline.pathname).toBe("/organizations/org/correlations/timeline");
  expect(timeline.searchParams.get("correlationId")).toBe(
    filters.correlationId,
  );
});

test("empty and unknown filters are left out", () => {
  const form = new Map([
    ["type", ""],
    ["other", "x"],
    ["environmentId", "e"],
  ]);
  expect(readFilters({ get: (name) => form.get(name) ?? null })).toEqual({
    environmentId: "e",
  });
  expect(eventsPath("org")).toBe("/organizations/org/events");
});

test("a time that the form cannot show whole is kept unless it is changed", () => {
  const before = "2026-12-23T09:30:10.5Z";
  expect(submittedTime(utcToLocal(before), before)).toBe(before);
  expect(submittedTime("2026-12-24T00:00", before)).toBe(
    localToUtc("2026-12-24T00:00"),
  );
  expect(submittedTime("", before)).toBe("");
  expect(submittedTime("", undefined)).toBe("");
});

test("a time field's value goes to UTC and back", () => {
  const utc = localToUtc("2026-12-23T09:30");
  expect(utc).toMatch(/Z$/);
  expect(utcToLocal(utc)).toBe("2026-12-23T09:30");
  expect(localToUtc("")).toBe("");
  expect(utcToLocal("not a time")).toBe("");
  expect(utcToLocal(undefined)).toBe("");
});
