"use client";

import type { ListedEvent } from "@continuityos/api-client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, useEffect, useId, useRef } from "react";
import { callApi } from "../client/api.ts";
import { formatInstant } from "../client/dates.ts";
import {
  type EventFilters,
  eventPath,
  eventsPath,
  readFilters,
  submittedTime,
  timelinePath,
  utcToLocal,
} from "../client/events.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import { Breadcrumbs, Section } from "../components/layout.tsx";
import { PagedList } from "../components/paged-list.tsx";
import { ProducerText } from "../components/producer-text.tsx";
import { Loading } from "../components/states.tsx";
import { useOrganization } from "./organization-shell.tsx";
import { EnvironmentName, EnvironmentOptions, usePlaces } from "./places.tsx";

/** What a time field accepts. Without a limit, a year can get six digits, which the API refuses. */
const EARLIEST = "0001-01-02T00:00";
const LATEST = "9999-12-30T23:59";

/** Stored events, newest first, with the filters in the address. */
export function EventsView() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const filters = readFilters(useSearchParams());
  const events = usePagedList(
    keys.events(organizationId, { ...filters, order: "desc" }),
    (cursor, signal) =>
      callApi("listEvents", {
        path: { organizationId },
        query: { ...filters, order: "desc", limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  const filtered = Object.keys(filters).length > 0;
  const address = eventsPath(organizationId, filters);
  const results = useRef<HTMLHeadingElement>(null);
  const applied = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the address has changed
  useEffect(() => {
    // The form that had the focus was replaced.
    if (applied.current) results.current?.focus();
    applied.current = false;
  }, [address]);

  return (
    <>
      <Breadcrumbs
        items={[
          {
            label: organization.name,
            href: `/organizations/${organizationId}`,
          },
          { label: "Events" },
        ]}
      />
      <h1 className="mt-2 text-2xl font-semibold">Events</h1>
      <p className="mt-1 text-sm text-slate-600">
        What applications have sent, newest first by the time each event gives.
      </p>
      <Section title="Filter">
        {/* A new form for new filters, so that the back button and links also change the fields. */}
        <Filters
          key={address}
          filters={filters}
          onApply={() => {
            applied.current = true;
          }}
        />
      </Section>
      <Section title="Results" titleRef={results}>
        <div className="flex items-center gap-4">
          <RefreshButton
            busy={events.isFetching}
            onClick={() => void events.refetch()}
          />
          <p role="status" className="text-sm text-slate-600">
            {events.data &&
              `${events.items.length} ${events.items.length === 1 ? "event" : "events"} shown${events.hasNextPage ? ", and there are more" : ""}`}
          </p>
        </div>
        <PagedList
          list={events}
          loading="Loading events…"
          what="the events of this organization"
          empty={
            filtered
              ? "No events match these filters."
              : "No events yet. An application needs an agent credential to send them."
          }
        >
          {(items) => (
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
              {items.map((event) => (
                <EventRow key={event.cosrecordid} event={event} />
              ))}
            </ul>
          )}
        </PagedList>
      </Section>
    </>
  );
}

function Filters({
  filters,
  onApply,
}: {
  filters: EventFilters;
  onApply: () => void;
}) {
  const organizationId = useOrganization().id;
  const router = useRouter();
  const places = usePlaces();
  const id = useId();
  // The menu can show the chosen environment only once it knows it.
  if (places.isPending) return <Loading label="Loading filters…" />;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    for (const name of ["from", "to"] as const)
      form.set(name, submittedTime(String(form.get(name)), filters[name]));
    onApply();
    router.push(eventsPath(organizationId, readFilters(form)));
  };
  const field =
    "mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2";
  return (
    <form
      onSubmit={submit}
      aria-label="Filter events"
      className="rounded-md border border-slate-200 bg-white p-4"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-env`} className="block text-sm font-medium">
            Environment
          </label>
          <select
            id={`${id}-env`}
            name="environmentId"
            defaultValue={filters.environmentId ?? ""}
            className={field}
          >
            <option value="">All environments</option>
            {places.data && <EnvironmentOptions places={places.data} />}
            {/* The list is filtered by it, so the menu must not say otherwise. */}
            {filters.environmentId &&
              !places.data?.environments.some(
                (item) => item.id === filters.environmentId,
              ) && (
                <option value={filters.environmentId}>
                  Unknown environment {filters.environmentId}
                </option>
              )}
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-type`} className="block text-sm font-medium">
            Type
          </label>
          <input
            id={`${id}-type`}
            name="type"
            defaultValue={filters.type}
            pattern="[a-z0-9._\-]{1,128}"
            title="Lowercase letters, digits, dots, hyphens and underscores"
            placeholder="order.created"
            className={field}
          />
        </div>
        <div>
          <label htmlFor={`${id}-from`} className="block text-sm font-medium">
            From
          </label>
          <input
            id={`${id}-from`}
            name="from"
            type="datetime-local"
            defaultValue={utcToLocal(filters.from)}
            min={EARLIEST}
            max={LATEST}
            className={field}
          />
        </div>
        <div>
          <label htmlFor={`${id}-to`} className="block text-sm font-medium">
            Before
          </label>
          <input
            id={`${id}-to`}
            name="to"
            type="datetime-local"
            defaultValue={utcToLocal(filters.to)}
            min={EARLIEST}
            max={LATEST}
            className={field}
          />
        </div>
        <div className="sm:col-span-2">
          <label htmlFor={`${id}-cor`} className="block text-sm font-medium">
            Correlation ID
          </label>
          <input
            id={`${id}-cor`}
            name="correlationId"
            defaultValue={filters.correlationId}
            maxLength={256}
            className={field}
          />
        </div>
      </div>
      {filters.credentialId && (
        <p className="mt-4 text-sm">
          <input
            type="hidden"
            name="credentialId"
            value={filters.credentialId}
          />
          Only events that the agent credential{" "}
          <span className="font-mono break-all">{filters.credentialId}</span>{" "}
          sent.
        </p>
      )}
      <div className="mt-4 flex items-center gap-4">
        <button
          type="submit"
          className="rounded-md bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800"
        >
          Apply filters
        </button>
        {Object.keys(filters).length > 0 && (
          <Link
            href={eventsPath(organizationId)}
            onClick={onApply}
            className="text-sm text-blue-800 underline"
          >
            Clear filters
          </Link>
        )}
      </div>
    </form>
  );
}

export function RefreshButton({
  busy,
  onClick,
}: {
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        if (!busy) onClick();
      }}
      aria-disabled={busy}
      className="rounded-md border border-slate-300 bg-white px-3 py-1 text-sm hover:bg-slate-100 aria-disabled:opacity-60"
    >
      Refresh
    </button>
  );
}

export function ClockSkewBadge() {
  return (
    <span
      title="The producer's clock and the gateway's differ by more than allowed, so the event time may be wrong."
      className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-900"
    >
      clock differs
    </span>
  );
}

function EventRow({ event }: { event: ListedEvent }) {
  const organizationId = useOrganization().id;
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <Link
          href={eventPath(organizationId, event.cosrecordid)}
          className="font-medium break-all text-blue-800 underline"
        >
          {event.type}
        </Link>
        <time dateTime={event.time} className="text-sm text-slate-600">
          {formatInstant(event.time)}
        </time>
        {event.cosclockskew && <ClockSkewBadge />}
      </div>
      <div className="mt-1 text-sm text-slate-600">
        <EnvironmentName environmentId={event.environmentid} />
      </div>
      <p className="mt-1 text-sm text-slate-600">
        From <ProducerText>{event.source}</ProducerText> · correlation{" "}
        <Link
          href={timelinePath(
            organizationId,
            event.environmentid,
            event.correlationid,
          )}
          className="text-blue-800 underline"
        >
          <ProducerText>{event.correlationid}</ProducerText>
        </Link>
      </p>
    </li>
  );
}
