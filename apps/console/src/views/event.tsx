"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { Fragment, type ReactNode, useRef, useState } from "react";
import { callApi } from "../client/api.ts";
import { formatInstant } from "../client/dates.ts";
import { eventsPath, timelinePath } from "../client/events.ts";
import {
  keepsExactNumbers,
  showJson,
  splitRightToLeft,
} from "../client/exact-json.ts";
import { keys } from "../client/query-keys.ts";
import { useIdParam } from "../client/route.ts";
import { Breadcrumbs, Section } from "../components/layout.tsx";
import { ProducerText } from "../components/producer-text.tsx";
import { Loading, NotFound, QueryFailure } from "../components/states.tsx";
import { ClockSkewBadge } from "./events.tsx";
import { useOrganization } from "./organization-shell.tsx";
import { EnvironmentName, ServiceName } from "./places.tsx";

export function EventView() {
  const recordId = useIdParam("recordId");
  if (!recordId) return <NotFound what="This event" />;
  return <EventDetail recordId={recordId} />;
}

/** Attributes shown on their own, in this order. Every other one is the producer's extension. */
const SHOWN = {
  id: "Event ID",
  source: "Source",
  subject: "Subject",
  sequence: "Sequence",
  causationid: "Caused by event",
  dataschema: "Data schema",
  datacontenttype: "Data format",
  traceparent: "Trace parent",
  tracestate: "Trace state",
} as const;
const ELSEWHERE = [
  "specversion",
  "type",
  "time",
  "correlationid",
  "tenantid",
  "projectid",
  "systemid",
  "environmentid",
  "serviceid",
  "cosrecordid",
  "cosreceivedtime",
  "cosclockskew",
];

function EventDetail({ recordId }: { recordId: string }) {
  const organization = useOrganization();
  const organizationId = organization.id;
  const event = useQuery({
    queryKey: keys.event(organizationId, recordId),
    // Stored events never change, and one can be megabytes.
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      const { event, credentialId } = await callApi("getEvent", {
        path: { organizationId, recordId },
        signal,
        exactNumbers: true,
      });
      const { data, ...attributes } = event;
      // As text at once: the cache may copy values, and a copy of an exact number is not one.
      return { attributes, credentialId, data: showJson(data) };
    },
  });
  if (event.isPending) return <Loading label="Loading event…" />;
  if (event.isError)
    return (
      <QueryFailure
        error={event.error}
        what="this event"
        onRetry={() => void event.refetch()}
      />
    );
  const { attributes, credentialId, data } = event.data;
  const extensions = Object.entries(attributes).filter(
    ([name]) => !Object.hasOwn(SHOWN, name) && !ELSEWHERE.includes(name),
  );

  return (
    <>
      <Breadcrumbs
        items={[
          {
            label: organization.name,
            href: `/organizations/${organizationId}`,
          },
          { label: "Events", href: eventsPath(organizationId) },
          { label: attributes.type },
        ]}
      />
      <h1 className="mt-2 text-2xl font-semibold break-all">
        {attributes.type}
      </h1>
      <Section title="Event">
        <Details>
          <Detail label="Time">
            {formatInstant(attributes.time)}{" "}
            <span className="text-slate-600">
              (sent as <ProducerText>{attributes.time}</ProducerText>)
            </span>{" "}
            {attributes.cosclockskew && <ClockSkewBadge />}
          </Detail>
          <Detail label="Correlation">
            <Link
              href={timelinePath(
                organizationId,
                attributes.environmentid,
                attributes.correlationid,
              )}
              className="text-blue-800 underline"
            >
              <ProducerText>{attributes.correlationid}</ProducerText>
            </Link>
          </Detail>
          {Object.entries(SHOWN).map(([name, label]) => {
            const value = attributes[name as keyof typeof SHOWN];
            return value === undefined ? null : (
              <Detail key={name} label={label}>
                <ProducerText>{value}</ProducerText>
              </Detail>
            );
          })}
        </Details>
      </Section>
      {extensions.length > 0 && (
        <Section title="Other attributes from the producer">
          <Details>
            {extensions.map(([name, value]) => (
              <Detail key={name} label={name}>
                <ProducerText>{String(value)}</ProducerText>
              </Detail>
            ))}
          </Details>
        </Section>
      )}
      <Section title="Data">
        {!keepsExactNumbers() && (
          <p className="text-sm text-amber-900">
            This browser rounds very large and very precise numbers. Update it
            to see them exactly.
          </p>
        )}
        <Data text={data} />
      </Section>
      <Section title="How it was received">
        <Details>
          <Detail label="Received">
            {formatInstant(attributes.cosreceivedtime)}
          </Detail>
          <Detail label="Environment">
            <EnvironmentName environmentId={attributes.environmentid} />
          </Detail>
          {attributes.serviceid && (
            <Detail label="Service">
              <ServiceName
                environmentId={attributes.environmentid}
                serviceId={attributes.serviceid}
              />
            </Detail>
          )}
          <Detail label="Agent credential">
            <Link
              href={eventsPath(organizationId, { credentialId })}
              className="text-blue-800 underline"
            >
              All events it sent
            </Link>{" "}
            <span className="font-mono break-all text-slate-600">
              {credentialId}
            </span>
          </Detail>
          <Detail label="Record ID">
            <span className="font-mono break-all">
              {attributes.cosrecordid}
            </span>
          </Detail>
        </Details>
      </Section>
    </>
  );
}

function Details({ children }: { children: ReactNode }) {
  return (
    <dl className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white text-sm">
      {children}
    </dl>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="px-4 py-2 sm:flex sm:gap-4">
      <dt className="shrink-0 font-medium sm:w-48">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

/** What is shown at first. Laying out megabytes of text makes the page slow. */
const FIRST_CHARACTERS = 50_000;

/** The event's data: untrusted, and shown as text only. */
function Data({ text }: { text: string }) {
  const [all, setAll] = useState(false);
  const region = useRef<HTMLElement>(null);
  const cut = !all && text.length > FIRST_CHARACTERS;
  return (
    <>
      {/* It scrolls, so the keyboard must reach it. */}
      <section
        ref={region}
        aria-label="Event data"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls needs the focus
        tabIndex={0}
        className="max-h-[32rem] overflow-auto rounded-md border border-slate-200 bg-white p-4"
      >
        <pre className="text-sm">
          {splitRightToLeft(cut ? text.slice(0, FIRST_CHARACTERS) : text).map(
            (part, index) => {
              const Part = index % 2 === 1 ? "bdi" : Fragment;
              // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one text have no other identity
              return <Part key={index}>{part}</Part>;
            },
          )}
        </pre>
      </section>
      {cut && (
        <p className="flex flex-wrap items-center gap-3 text-sm">
          Only the first {FIRST_CHARACTERS.toLocaleString()} of{" "}
          {text.length.toLocaleString()} characters are shown.
          <button
            type="button"
            onClick={() => {
              setAll(true);
              // This button goes away.
              region.current?.focus();
            }}
            className="rounded-md border border-slate-300 bg-white px-3 py-1 hover:bg-slate-100"
          >
            Show all
          </button>
        </p>
      )}
    </>
  );
}
