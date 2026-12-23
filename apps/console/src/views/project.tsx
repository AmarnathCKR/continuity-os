"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { type FormEvent, useState } from "react";
import { callApi } from "../client/api.ts";
import { useIdempotencyKey } from "../client/idempotency.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import {
  canWriteRegistry,
  parseTags,
  suggestSlug,
} from "../client/registry.ts";
import { useIdParam } from "../client/route.ts";
import { useUser } from "../client/session.tsx";
import { ArchivedBadge } from "../components/badges.tsx";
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

export function ProjectView() {
  const projectId = useIdParam("projectId");
  if (!projectId) return <NotFound what="This project" />;
  return <Project projectId={projectId} />;
}

function Project({ projectId }: { projectId: string }) {
  const organization = useOrganization();
  const organizationId = organization.id;
  const project = useQuery({
    queryKey: keys.project(organizationId, projectId),
    queryFn: ({ signal }) =>
      callApi("getProject", { path: { organizationId, projectId }, signal }),
  });
  const systems = usePagedList(
    keys.systems(organizationId, projectId),
    (cursor, signal) =>
      callApi("listSystems", {
        path: { organizationId },
        query: { projectId, limit: PAGE_SIZE, cursor },
        signal,
      }),
  );

  if (project.isPending) return <Loading label="Loading project…" />;
  if (project.isError)
    return (
      <QueryFailure
        error={project.error}
        what="this project"
        onRetry={() => void project.refetch()}
      />
    );
  const canWrite =
    canWriteRegistry(organization.role) && project.data.status === "active";

  return (
    <>
      <Breadcrumbs
        items={[
          {
            label: organization.name,
            href: `/organizations/${organizationId}`,
          },
          { label: project.data.name },
        ]}
      />
      <h1 className="mt-2 text-2xl font-semibold">
        {project.data.name}
        <ArchivedBadge status={project.data.status} />
      </h1>
      {project.data.description && (
        <p className="mt-1 text-slate-600">{project.data.description}</p>
      )}
      <Section title="Systems">
        {systems.isPending ? (
          <Loading label="Loading systems…" />
        ) : systems.isError ? (
          <QueryFailure
            error={systems.error}
            what="the systems of this project"
            onRetry={() => void systems.refetch()}
          />
        ) : systems.items.length === 0 ? (
          <Empty>
            No systems in this project yet.
            {canWrite ? " Register the first one below." : ""}
          </Empty>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {systems.items.map((system) => (
              <li key={system.id} className="px-4 py-3">
                <Link
                  href={`/organizations/${organizationId}/systems/${system.id}`}
                  className="font-medium text-blue-800 underline"
                >
                  {system.name}
                </Link>
                <ArchivedBadge status={system.status} />
                <p className="mt-1 text-sm text-slate-600">
                  {[
                    system.owner && `Owner: ${system.owner}`,
                    system.tags.join(", "),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        )}
        <LoadMore
          hasMore={systems.hasNextPage}
          loading={systems.isFetchingNextPage}
          onClick={() => void systems.fetchNextPage()}
        />
        {canWrite && (
          <CreateSystem organizationId={organizationId} projectId={projectId} />
        )}
      </Section>
    </>
  );
}

function CreateSystem({
  organizationId,
  projectId,
}: {
  organizationId: string;
  projectId: string;
}) {
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const idempotency = useIdempotencyKey();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState<string | null>(null);
  const [owner, setOwner] = useState("");
  const [tags, setTags] = useState("");
  const [created, setCreated] = useState("");
  const effectiveSlug = slug ?? suggestSlug(name);

  const create = useMutation({
    mutationFn: () =>
      callApi("createSystem", {
        path: { organizationId },
        body: {
          projectId,
          name: name.trim(),
          slug: effectiveSlug,
          owner: owner.trim() || null,
          tags: parseTags(tags),
        },
        csrfToken,
        idempotencyKey: idempotency.key(),
      }),
    onSuccess: (system) => {
      idempotency.reset();
      setName("");
      setSlug(null);
      setOwner("");
      setTags("");
      setCreated(`System ${system.name} registered.`);
      void client.invalidateQueries({
        queryKey: keys.systems(organizationId, projectId),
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
    <FormSection title="Register a system">
      <form onSubmit={submit} className="space-y-4">
        <TextField
          label="Name"
          name="name"
          value={name}
          onChange={(value) => changed(() => setName(value))}
          error={errors.name}
          required
          maxLength={100}
        />
        <TextField
          label="Slug"
          name="slug"
          value={effectiveSlug}
          onChange={(value) => changed(() => setSlug(value))}
          error={errors.slug}
          hint="Unique in this organization. It cannot be changed later."
          required
          pattern="[a-z0-9]+(-[a-z0-9]+)*"
          maxLength={63}
        />
        <TextField
          label="Owner"
          name="owner"
          value={owner}
          onChange={(value) => changed(() => setOwner(value))}
          error={errors.owner}
          hint="The responsible team or person."
          maxLength={100}
        />
        <TextField
          label="Tags"
          name="tags"
          value={tags}
          onChange={(value) => changed(() => setTags(value))}
          error={errors.tags}
          hint="Separated by commas or spaces, such as team:payments tier-1."
        />
        <FormError
          error={create.error}
          fields={["name", "slug", "owner", "tags"]}
        />
        <SubmitButton pending={create.isPending}>Register system</SubmitButton>
        <Announcement message={created} />
      </form>
    </FormSection>
  );
}
