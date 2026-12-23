"use client";

import type { AgentCredential } from "@continuityos/api-client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { callApi, outcomeUnknown } from "../client/api.ts";
import { formatDate } from "../client/dates.ts";
import { eventsPath } from "../client/events.ts";
import { useIdempotencyKey } from "../client/idempotency.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import { canManageCredentials } from "../client/roles.ts";
import { useUser } from "../client/session.tsx";
import { ConfirmDialog } from "../components/confirm-dialog.tsx";
import {
  FormError,
  FormSection,
  fieldErrors,
  SubmitButton,
  TextField,
} from "../components/forms.tsx";
import { Announcement, Breadcrumbs, Section } from "../components/layout.tsx";
import { AlreadyShown, OneTimeValue } from "../components/one-time-value.tsx";
import { PagedList } from "../components/paged-list.tsx";
import { Loading, QueryFailure } from "../components/states.tsx";
import { useOrganization } from "./organization-shell.tsx";
import {
  EnvironmentName,
  EnvironmentOptions,
  ServiceName,
  usePlaces,
  useServicesIn,
} from "./places.tsx";

/** Agent credentials: what producers send events with (ADR-0008). For owners and admins. */
export function AgentCredentialsView() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const credentials = usePagedList(
    keys.agentCredentials(organizationId),
    (cursor, signal) =>
      callApi("listAgentCredentials", {
        path: { organizationId },
        query: { limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  const manages = canManageCredentials(organization.role);

  return (
    <>
      <Breadcrumbs
        items={[
          {
            label: organization.name,
            href: `/organizations/${organizationId}`,
          },
          { label: "Agent credentials" },
        ]}
      />
      <h1 className="mt-2 text-2xl font-semibold">Agent credentials</h1>
      <p className="mt-1 text-sm text-slate-600">
        An application needs one to send events. Each works for one environment,
        and can only send events.
      </p>
      <Section title="Credentials">
        {manages && <CreateCredential />}
        <PagedList
          list={credentials}
          loading="Loading agent credentials…"
          what="the agent credentials of this organization"
          empty="No agent credentials yet."
        >
          {(items) => (
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
              {items.map((credential) => (
                <CredentialRow key={credential.id} credential={credential} />
              ))}
            </ul>
          )}
        </PagedList>
      </Section>
    </>
  );
}

function CreateCredential() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const idempotency = useIdempotencyKey();
  const places = usePlaces();
  const environmentId = useId();
  const serviceId = useId();
  const start = useRef<HTMLDivElement>(null);
  const [name, setName] = useState("");
  const [environment, setEnvironment] = useState("");
  const [service, setService] = useState("");

  const services = useServicesIn(environment, environment !== "");

  // `isPending` shows only after the next render. A double click is faster, and its second answer, without the
  // secret, would replace the first.
  const sending = useRef(false);

  const create = useMutation({
    // The result holds the token: keep it only while this form shows it.
    gcTime: 0,
    onSettled: () => {
      sending.current = false;
    },
    mutationFn: () =>
      callApi("createAgentCredential", {
        path: { organizationId },
        body: {
          name: name.trim(),
          environmentId: environment,
          ...(service && { serviceId: service }),
        },
        csrfToken,
        idempotencyKey: idempotency.key(),
      }),
    onSuccess: () => {
      idempotency.reset();
      setName("");
      setService("");
      void client.invalidateQueries({
        queryKey: keys.agentCredentials(organizationId),
      });
    },
  });
  const errors = fieldErrors(create.error);
  const changed = (apply: () => void) => {
    // The answer to what was sent holds a token. An edit now would throw it away.
    if (sending.current) return;
    apply();
    create.reset();
    idempotency.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Without the list, a credential for every service could be created by mistake.
    if (sending.current || services.isLoading) return;
    sending.current = true;
    create.mutate();
  };
  const done = () => {
    create.reset();
    // The button that had the focus is gone.
    start.current?.focus();
  };

  return (
    <FormSection title="Create an agent credential">
      <div ref={start} tabIndex={-1} className="outline-none">
        {create.data ? (
          <CreatedCredential
            credential={create.data.credential}
            token={create.data.token}
            onDone={done}
          />
        ) : places.isPending ? (
          <Loading label="Loading environments…" />
        ) : places.isError ? (
          <QueryFailure
            error={places.error}
            what="the environments of this organization"
            onRetry={() => void places.refetch()}
          />
        ) : places.data.environments.length === 0 ? (
          <p className="text-sm text-slate-600">
            A credential belongs to an environment, and there is none yet.{" "}
            <Link
              href={`/organizations/${organizationId}`}
              className="text-blue-800 underline"
            >
              Open a project&apos;s system
            </Link>{" "}
            to register one.
          </p>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <TextField
              label="Name"
              name="name"
              value={name}
              onChange={(value) => changed(() => setName(value))}
              error={errors.name}
              hint="What will use it, such as checkout-api. Everyone who manages credentials sees this."
              required
              maxLength={100}
            />
            <div>
              <label
                htmlFor={environmentId}
                className="block text-sm font-medium"
              >
                Environment
              </label>
              <select
                id={environmentId}
                name="environmentId"
                required
                value={environment}
                onChange={(event) =>
                  changed(() => {
                    setEnvironment(event.target.value);
                    // It may not run in the other environment.
                    setService("");
                  })
                }
                className="mt-1 block rounded-md border border-slate-300 bg-white px-3 py-2"
              >
                <option value="">Choose an environment</option>
                <EnvironmentOptions places={places.data} activeOnly />
              </select>
            </div>
            <div>
              <label htmlFor={serviceId} className="block text-sm font-medium">
                Service
                <span className="font-normal text-slate-500"> (optional)</span>
              </label>
              <select
                id={serviceId}
                name="serviceId"
                value={service}
                onChange={(event) =>
                  changed(() => setService(event.target.value))
                }
                aria-describedby={`${serviceId}-hint`}
                aria-busy={services.isLoading}
                className="mt-1 block rounded-md border border-slate-300 bg-white px-3 py-2"
              >
                <option value="">
                  {services.isLoading
                    ? "Loading services…"
                    : "Any service, or none"}
                </option>
                {services.data?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              <p
                id={`${serviceId}-hint`}
                className="mt-1 text-sm text-slate-600"
              >
                {services.isError
                  ? "The services could not be loaded, so none can be chosen now."
                  : services.data?.length === 0
                    ? "No service is registered in this environment."
                    : "With a service, the credential can send only that service's events."}
              </p>
            </div>
            <FormError
              error={create.error}
              fields={["name", "environmentId", "serviceId"]}
            />
            <SubmitButton
              pending={create.isPending || services.isLoading}
              pendingLabel={
                services.isLoading ? "Loading services…" : "Creating…"
              }
            >
              Create credential
            </SubmitButton>
          </form>
        )}
      </div>
    </FormSection>
  );
}

/** The token, shown once. It stays in memory only, until "Done" or leaving the page. */
function CreatedCredential({
  credential,
  token,
  onDone,
}: {
  credential: AgentCredential;
  token: string | undefined;
  onDone: () => void;
}) {
  if (!token)
    return (
      <AlreadyShown onDone={onDone}>
        <p>
          The credential {credential.name} was created by an earlier try whose
          answer was lost, and its token with it. Revoke it below and create
          another.
        </p>
      </AlreadyShown>
    );
  return (
    <OneTimeValue
      label="Agent token"
      value={token}
      copyLabel="Copy token"
      onDone={onDone}
    >
      <p>
        Credential {credential.name} created. It expires{" "}
        {formatDate(credential.expiresAt)}.
      </p>
      <p>
        <strong>This token is shown only once.</strong> Store it where the
        application keeps its secrets, never in source code. Whoever has it can
        send events as this application.
      </p>
    </OneTimeValue>
  );
}

const STATUS_STYLES: Record<AgentCredential["status"], string> = {
  active: "border-emerald-300 bg-emerald-50 text-emerald-900",
  expired: "border-amber-300 bg-amber-50 text-amber-900",
  revoked: "border-slate-300 bg-slate-100 text-slate-700",
};

function CredentialRow({ credential }: { credential: AgentCredential }) {
  const organization = useOrganization();
  const organizationId = organization.id;
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const row = useRef<HTMLLIElement>(null);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState("");
  const revoke = useMutation({
    mutationFn: () =>
      callApi("revokeAgentCredential", {
        path: { organizationId, credentialId: credential.id },
        csrfToken,
      }),
    onSuccess: () => {
      setConfirming(false);
      setDone(`${credential.name} is revoked.`);
    },
    // Also after a failure: it may have been revoked although no answer arrived. Not returned, because the
    // failure must show at once, and not after this has failed too.
    onSettled: () => {
      void client.invalidateQueries({
        queryKey: keys.agentCredentials(organizationId),
      });
    },
  });
  const close = () => {
    setConfirming(false);
    if (!revoke.isPending) revoke.reset();
  };
  const revoked = credential.status === "revoked";
  useEffect(() => {
    // The button that had the focus is gone.
    if (revoked && done !== "" && document.activeElement === document.body)
      row.current?.focus();
  }, [revoked, done]);
  const failure = (
    <>
      <FormError error={revoke.error} fields={[]} />
      {outcomeUnknown(revoke.error) && (
        <p role="alert" className="text-sm font-medium text-red-800">
          It is not known whether the credential was revoked, so its token may
          still work. Try again until it succeeds; repeating is safe.
        </p>
      )}
    </>
  );

  return (
    <li ref={row} tabIndex={-1} className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium break-all">{credential.name}</span>
        <span
          className={`rounded border px-2 py-0.5 text-xs font-semibold ${STATUS_STYLES[credential.status]}`}
        >
          {credential.status}
        </span>
        {!revoked && (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            aria-label={`Revoke ${credential.name}`}
            className="ml-auto rounded-md border border-red-300 px-3 py-1 text-sm text-red-800 hover:bg-red-50"
          >
            Revoke
          </button>
        )}
      </div>
      <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-600">
        <EnvironmentName environmentId={credential.environmentId} />
        {credential.serviceId && (
          <span>
            only service{" "}
            <ServiceName
              environmentId={credential.environmentId}
              serviceId={credential.serviceId}
            />
          </span>
        )}
      </p>
      <p className="mt-1 text-sm text-slate-600">
        Created {formatDate(credential.createdAt)} ·{" "}
        {credential.revokedAt
          ? `revoked ${formatDate(credential.revokedAt)}`
          : `${credential.status === "expired" ? "expired" : "expires"} ${formatDate(credential.expiresAt)}`}{" "}
        ·{" "}
        <Link
          href={eventsPath(organizationId, { credentialId: credential.id })}
          className="text-blue-800 underline"
        >
          Events it sent
        </Link>
      </p>
      {/* The dialog can be closed before the answer arrives. */}
      {!confirming && failure}
      <Announcement message={done} />
      <ConfirmDialog
        open={confirming}
        title={`Revoke ${credential.name}?`}
        confirmLabel="Revoke credential"
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate()}
        onClose={close}
      >
        <p>
          Its token stops working at once, and the application that uses it can
          send no more events. This cannot be undone.
        </p>
        <p>Events it has already sent stay.</p>
        {confirming && failure}
      </ConfirmDialog>
    </li>
  );
}
