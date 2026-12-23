"use client";

import type { Environment } from "@continuityos/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { callApi } from "../client/api.ts";
import { useIdempotencyKey } from "../client/idempotency.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import {
  canWriteRegistry,
  ENVIRONMENT_KINDS,
  parseTags,
} from "../client/registry.ts";
import { useIdParam } from "../client/route.ts";
import { useUser } from "../client/session.tsx";
import { ArchivedBadge, EnvironmentBadge } from "../components/badges.tsx";
import {
  FormError,
  FormSection,
  fieldErrors,
  SubmitButton,
  TextField,
} from "../components/forms.tsx";
import {
  Announcement,
  Breadcrumbs,
  LoadMore,
  Section,
} from "../components/layout.tsx";
import {
  Empty,
  Loading,
  NotFound,
  QueryFailure,
} from "../components/states.tsx";
import { useOrganization } from "./organization-shell.tsx";

const NAME_PATTERN = "[a-z0-9]+(-[a-z0-9]+)*";

export function SystemView() {
  const systemId = useIdParam("systemId");
  if (!systemId) return <NotFound what="This system" />;
  return <SystemDetail systemId={systemId} />;
}

function SystemDetail({ systemId }: { systemId: string }) {
  const organization = useOrganization();
  const organizationId = organization.id;
  const system = useQuery({
    queryKey: keys.system(organizationId, systemId),
    queryFn: ({ signal }) =>
      callApi("getSystem", { path: { organizationId, systemId }, signal }),
  });
  const projectId = system.data?.projectId;
  const project = useQuery({
    queryKey: keys.project(organizationId, projectId ?? ""),
    queryFn: ({ signal }) =>
      callApi("getProject", {
        path: { organizationId, projectId: projectId ?? "" },
        signal,
      }),
    enabled: projectId !== undefined,
  });
  const environments = usePagedList(
    keys.environments(organizationId, systemId),
    (cursor, signal) =>
      callApi("listEnvironments", {
        path: { organizationId },
        query: { systemId, limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  const services = usePagedList(
    keys.services(organizationId, systemId),
    (cursor, signal) =>
      callApi("listServices", {
        path: { organizationId },
        query: { systemId, limit: PAGE_SIZE, cursor },
        signal,
      }),
  );

  if (system.isPending) return <Loading label="Loading system…" />;
  if (system.isError)
    return (
      <QueryFailure
        error={system.error}
        what="this system"
        onRetry={() => void system.refetch()}
      />
    );
  const canWrite =
    canWriteRegistry(organization.role) && system.data.status === "active";
  const environmentNames = new Map(
    environments.items.map((environment) => [environment.id, environment]),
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
            label: project.data?.name ?? "Project",
            href: `/organizations/${organizationId}/projects/${system.data.projectId}`,
          },
          { label: system.data.name },
        ]}
      />
      <h1 className="mt-2 text-2xl font-semibold">
        {system.data.name}
        <ArchivedBadge status={system.data.status} />
      </h1>
      <p className="mt-1 text-sm text-slate-600">
        {[
          system.data.owner && `Owner: ${system.data.owner}`,
          system.data.tags.length > 0 && `Tags: ${system.data.tags.join(", ")}`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>

      <Section title="Environments">
        {environments.isPending ? (
          <Loading label="Loading environments…" />
        ) : environments.isError ? (
          <QueryFailure
            error={environments.error}
            what="the environments of this system"
            onRetry={() => void environments.refetch()}
          />
        ) : environments.items.length === 0 ? (
          <Empty>No environments registered yet.</Empty>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {environments.items.map((environment) => (
              <li
                key={environment.id}
                className="flex items-center gap-3 px-4 py-3"
              >
                <EnvironmentBadge kind={environment.kind} />
                <span className="font-medium">{environment.name}</span>
                {environment.regionLabel && (
                  <span className="text-sm text-slate-600">
                    {environment.regionLabel}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        <LoadMore
          hasMore={environments.hasNextPage}
          loading={environments.isFetchingNextPage}
          onClick={() => void environments.fetchNextPage()}
        />
        {canWrite && (
          <CreateEnvironment
            organizationId={organizationId}
            systemId={systemId}
          />
        )}
      </Section>

      <Section title="Services">
        {services.isPending ? (
          <Loading label="Loading services…" />
        ) : services.isError ? (
          <QueryFailure
            error={services.error}
            what="the services of this system"
            onRetry={() => void services.refetch()}
          />
        ) : services.items.length === 0 ? (
          <Empty>No services registered yet.</Empty>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {services.items.map((service) => (
              <li key={service.id} className="px-4 py-3">
                <span className="font-medium">{service.name}</span>
                <p className="mt-1 flex flex-wrap items-center gap-2 text-sm text-slate-600">
                  {service.owner && <span>Owner: {service.owner}</span>}
                  {service.tags.length > 0 && (
                    <span>Tags: {service.tags.join(", ")}</span>
                  )}
                  {service.environmentIds.map((id) => {
                    const environment = environmentNames.get(id);
                    return environment ? (
                      <span key={id} className="flex items-center gap-1">
                        <EnvironmentBadge kind={environment.kind} />
                        {environment.name}
                      </span>
                    ) : null;
                  })}
                </p>
              </li>
            ))}
          </ul>
        )}
        <LoadMore
          hasMore={services.hasNextPage}
          loading={services.isFetchingNextPage}
          onClick={() => void services.fetchNextPage()}
        />
        {canWrite && (
          <CreateService
            organizationId={organizationId}
            systemId={systemId}
            environments={environments.items}
          />
        )}
      </Section>
    </>
  );
}

function CreateEnvironment({
  organizationId,
  systemId,
}: {
  organizationId: string;
  systemId: string;
}) {
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const idempotency = useIdempotencyKey();
  const kindId = useId();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Environment["kind"]>("sandbox");
  const [region, setRegion] = useState("");
  const [created, setCreated] = useState("");

  const create = useMutation({
    mutationFn: () =>
      callApi("createEnvironment", {
        path: { organizationId },
        body: {
          systemId,
          name: name.trim(),
          kind,
          ...(region.trim() && { regionLabel: region.trim() }),
        },
        csrfToken,
        idempotencyKey: idempotency.key(),
      }),
    onSuccess: (environment) => {
      idempotency.reset();
      setName("");
      setRegion("");
      setCreated(`Environment ${environment.name} registered.`);
      void client.invalidateQueries({
        queryKey: keys.environments(organizationId, systemId),
      });
      void client.invalidateQueries({ queryKey: keys.places(organizationId) });
    },
  });
  const errors = fieldErrors(create.error);
  const changed = (apply: () => void) => {
    apply();
    create.reset();
    setCreated("");
    idempotency.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!create.isPending) create.mutate();
  };

  return (
    <FormSection title="Register an environment">
      <form onSubmit={submit} className="space-y-4">
        <TextField
          label="Name"
          name="name"
          value={name}
          onChange={(value) => changed(() => setName(value))}
          error={errors.name}
          hint="Lowercase letters, digits and hyphens, unique in this system."
          required
          pattern={NAME_PATTERN}
          maxLength={63}
        />
        <div>
          <label htmlFor={kindId} className="block text-sm font-medium">
            Kind
          </label>
          <select
            id={kindId}
            name="kind"
            value={kind}
            onChange={(event) =>
              changed(() => setKind(event.target.value as Environment["kind"]))
            }
            aria-describedby={`${kindId}-hint`}
            className="mt-1 block rounded-md border border-slate-300 bg-white px-3 py-2"
          >
            {ENVIRONMENT_KINDS.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
          <p id={`${kindId}-hint`} className="mt-1 text-sm text-slate-600">
            Production environments cannot be registered in this release.
          </p>
        </div>
        <TextField
          label="Region"
          name="regionLabel"
          value={region}
          onChange={(value) => changed(() => setRegion(value))}
          error={errors.regionLabel}
          hint="Free text, such as a region name or local."
          maxLength={63}
        />
        <FormError
          error={create.error}
          fields={["name", "kind", "regionLabel"]}
        />
        <SubmitButton pending={create.isPending}>
          Register environment
        </SubmitButton>
        <Announcement message={created} />
      </form>
    </FormSection>
  );
}

function CreateService({
  organizationId,
  systemId,
  environments,
}: {
  organizationId: string;
  systemId: string;
  environments: readonly Environment[];
}) {
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const idempotency = useIdempotencyKey();
  const [name, setName] = useState("");
  const [owner, setOwner] = useState("");
  const [tags, setTags] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [created, setCreated] = useState("");

  const create = useMutation({
    mutationFn: () =>
      callApi("createService", {
        path: { organizationId },
        body: {
          systemId,
          name: name.trim(),
          owner: owner.trim() || null,
          tags: parseTags(tags),
          environmentIds: [...selected],
        },
        csrfToken,
        idempotencyKey: idempotency.key(),
      }),
    onSuccess: (service) => {
      idempotency.reset();
      setName("");
      setOwner("");
      setTags("");
      setSelected(new Set());
      setCreated(`Service ${service.name} registered.`);
      void client.invalidateQueries({
        queryKey: keys.allServices(organizationId),
      });
    },
  });
  const errors = fieldErrors(create.error);
  const changed = (apply: () => void) => {
    apply();
    create.reset();
    setCreated("");
    idempotency.reset();
  };
  const toggle = (id: string) =>
    changed(() =>
      setSelected((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!create.isPending) create.mutate();
  };

  return (
    <FormSection title="Register a service">
      <form onSubmit={submit} className="space-y-4">
        <TextField
          label="Name"
          name="name"
          value={name}
          onChange={(value) => changed(() => setName(value))}
          error={errors.name}
          hint="Lowercase letters, digits and hyphens, unique in this system."
          required
          pattern={NAME_PATTERN}
          maxLength={63}
        />
        <TextField
          label="Owner"
          name="owner"
          value={owner}
          onChange={(value) => changed(() => setOwner(value))}
          error={errors.owner}
          maxLength={100}
        />
        <TextField
          label="Tags"
          name="tags"
          value={tags}
          onChange={(value) => changed(() => setTags(value))}
          error={errors.tags}
          hint="Separated by commas or spaces."
        />
        <fieldset>
          <legend className="text-sm font-medium">Runs in</legend>
          {environments.length === 0 ? (
            <p className="mt-1 text-sm text-slate-600">
              Register an environment first to link this service to it.
            </p>
          ) : (
            <div className="mt-1 space-y-1">
              {environments.map((environment) => (
                <label
                  key={environment.id}
                  className="flex items-center gap-2 text-sm"
                >
                  <input
                    type="checkbox"
                    checked={selected.has(environment.id)}
                    onChange={() => toggle(environment.id)}
                  />
                  {environment.name}
                  <EnvironmentBadge kind={environment.kind} />
                </label>
              ))}
            </div>
          )}
          {errors.environmentIds && (
            <p className="mt-1 text-sm text-red-800">{errors.environmentIds}</p>
          )}
        </fieldset>
        <FormError
          error={create.error}
          fields={["name", "owner", "tags", "environmentIds"]}
        />
        <SubmitButton pending={create.isPending}>Register service</SubmitButton>
        <Announcement message={created} />
      </form>
    </FormSection>
  );
}
