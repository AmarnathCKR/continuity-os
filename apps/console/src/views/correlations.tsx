"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { callApi } from "../client/api.ts";
import { formatInstant } from "../client/dates.ts";
import { eventPath, eventsPath, timelinePath } from "../client/events.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import { Breadcrumbs, Section } from "../components/layout.tsx";
import { PagedList } from "../components/paged-list.tsx";
import { ProducerText } from "../components/producer-text.tsx";
import { NotFound } from "../components/states.tsx";
import { ClockSkewBadge, RefreshButton } from "./events.tsx";
import { useOrganization } from "./organization-shell.tsx";
import { EnvironmentName } from "./places.tsx";

/** Groups of events that belong together, such as one checkout. The one with the latest event is first. */
export function CorrelationsView() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const correlations = usePagedList(
    keys.correlations(organizationId),
    (cursor, signal) =>
      callApi("listCorrelations", {
        path: { organizationId },
        query: { limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  return (
    <>
      <Breadcrumbs
        items={[
          {
            label: organization.name,
            href: `/organizations/${organizationId}`,
          },
          { label: "Correlations" },
        ]}
      />
      <h1 className="mt-2 text-2xl font-semibold">Correlations</h1>
      <p className="mt-1 text-sm text-slate-600">
        Events with the same correlation ID belong together, such as those of
        one order. This list is made after events arrive, so it can be behind{" "}
        <Link
          href={eventsPath(organizationId)}
          className="text-blue-800 underline"
        >
          the events
        </Link>
        .
      </p>
      <Section title="Latest first">
        <RefreshButton
          busy={correlations.isFetching}
          onClick={() => void correlations.refetch()}
        />
        <PagedList
          list={correlations}
          loading="Loading correlations…"
          what="the correlations of this organization"
          empty="No correlations yet."
        >
          {(items) => (
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
              {items.map((item) => (
                <li
                  key={`${item.environmentId} ${item.correlationId}`}
                  className="px-4 py-3"
                >
                  <div className="flex flex-wrap items-center gap-3">
                    <Link
                      href={timelinePath(
                        organizationId,
                        item.environmentId,
                        item.correlationId,
                      )}
                      className="font-medium text-blue-800 underline"
                    >
                      <ProducerText>{item.correlationId}</ProducerText>
                    </Link>
                    <span className="text-sm text-slate-600">
                      {item.eventCount}{" "}
                      {item.eventCount === 1 ? "event" : "events"}
                    </span>
                  </div>
                  <div className="mt-1 text-sm text-slate-600">
                    <EnvironmentName environmentId={item.environmentId} />
                  </div>
                  <p className="mt-1 text-sm break-words text-slate-600">
                    {formatInstant(item.firstEventTime)} to{" "}
                    {formatInstant(item.lastEventTime)} · latest:{" "}
                    {item.latestType}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </PagedList>
      </Section>
    </>
  );
}

export function TimelineView() {
  const params = useSearchParams();
  const environmentId = params.get("environmentId");
  const correlationId = params.get("correlationId");
  if (!environmentId || !correlationId)
    return <NotFound what="This correlation" />;
  return (
    <Timeline environmentId={environmentId} correlationId={correlationId} />
  );
}

/** One correlation's events from the first to the last, read from the events themselves, so never behind. */
function Timeline({
  environmentId,
  correlationId,
}: {
  environmentId: string;
  correlationId: string;
}) {
  const organization = useOrganization();
  const organizationId = organization.id;
  const query = { environmentId, correlationId, order: "asc" } as const;
  const events = usePagedList(
    keys.events(organizationId, query),
    (cursor, signal) =>
      callApi("listEvents", {
        path: { organizationId },
        query: { ...query, limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  return (
    <>
      <Breadcrumbs
        items={[
          {
            label: organization.name,
            href: `/organizations/${organizationId}`,
          },
          {
            label: "Correlations",
            href: `/organizations/${organizationId}/correlations`,
          },
          { label: "Timeline" },
        ]}
      />
      <h1 className="mt-2 text-2xl font-semibold">
        Timeline of <ProducerText>{correlationId}</ProducerText>
      </h1>
      <div className="mt-1 text-sm text-slate-600">
        <EnvironmentName environmentId={environmentId} />
      </div>
      <Section title="Oldest first">
        <RefreshButton
          busy={events.isFetching}
          onClick={() => void events.refetch()}
        />
        <PagedList
          list={events}
          loading="Loading timeline…"
          what="the events of this organization"
          empty="No events have this correlation ID in this environment."
        >
          {(items) => (
            <ol className="ml-2 border-l-2 border-slate-300">
              {items.map((event) => (
                <li key={event.cosrecordid} className="py-2 pl-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <time
                      dateTime={event.time}
                      className="text-sm text-slate-600"
                    >
                      {formatInstant(event.time)}
                    </time>
                    <Link
                      href={eventPath(organizationId, event.cosrecordid)}
                      className="font-medium break-all text-blue-800 underline"
                    >
                      {event.type}
                    </Link>
                    {event.cosclockskew && <ClockSkewBadge />}
                  </div>
                  <p className="text-sm text-slate-600">
                    From <ProducerText>{event.source}</ProducerText>
                    {event.causationid && (
                      <>
                        {" "}
                        · caused by{" "}
                        <ProducerText>{event.causationid}</ProducerText>
                      </>
                    )}
                  </p>
                </li>
              ))}
            </ol>
          )}
        </PagedList>
      </Section>
    </>
  );
}
