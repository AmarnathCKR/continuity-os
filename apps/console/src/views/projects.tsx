"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { type FormEvent, useState } from "react";
import { callApi } from "../client/api.ts";
import { useIdempotencyKey } from "../client/idempotency.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import { canWriteRegistry, suggestSlug } from "../client/registry.ts";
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
import { Empty, Loading, QueryFailure } from "../components/states.tsx";
import { useOrganization } from "./organization-shell.tsx";

export function ProjectsView() {
  const organization = useOrganization();
  const organizationId = organization.id;
  const projects = usePagedList(
    keys.projects(organizationId),
    (cursor, signal) =>
      callApi("listProjects", {
        path: { organizationId },
        query: { limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  const canWrite = canWriteRegistry(organization.role);

  return (
    <>
      <Breadcrumbs items={[{ label: organization.name }]} />
      <h1 className="mt-2 text-2xl font-semibold">Projects</h1>
      <Section title="All projects">
        {projects.isPending ? (
          <Loading label="Loading projects…" />
        ) : projects.isError ? (
          <QueryFailure
            error={projects.error}
            what="the projects of this organization"
            onRetry={() => void projects.refetch()}
          />
        ) : projects.items.length === 0 ? (
          <Empty>
            No projects yet.
            {canWrite
              ? " Create the first one below."
              : " An owner or admin can create one."}
          </Empty>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
            {projects.items.map((project) => (
              <li key={project.id} className="px-4 py-3">
                <Link
                  href={`/organizations/${organizationId}/projects/${project.id}`}
                  className="font-medium text-blue-800 underline"
                >
                  {project.name}
                </Link>
                <ArchivedBadge status={project.status} />
                {project.description && (
                  <p className="mt-1 text-sm text-slate-600">
                    {project.description}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        <LoadMore
          hasMore={projects.hasNextPage}
          loading={projects.isFetchingNextPage}
          onClick={() => void projects.fetchNextPage()}
        />
        {canWrite && <CreateProject organizationId={organizationId} />}
      </Section>
    </>
  );
}

function CreateProject({ organizationId }: { organizationId: string }) {
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const idempotency = useIdempotencyKey();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState<string | null>(null);
  const [description, setDescription] = useState("");
  const [created, setCreated] = useState("");
  const effectiveSlug = slug ?? suggestSlug(name);

  const create = useMutation({
    mutationFn: () =>
      callApi("createProject", {
        path: { organizationId },
        body: {
          name: name.trim(),
          slug: effectiveSlug,
          ...(description.trim() && { description: description.trim() }),
        },
        csrfToken,
        idempotencyKey: idempotency.key(),
      }),
    onSuccess: (project) => {
      idempotency.reset();
      setName("");
      setSlug(null);
      setDescription("");
      setCreated(`Project ${project.name} created.`);
      void client.invalidateQueries({
        queryKey: keys.projects(organizationId),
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
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!create.isPending) create.mutate();
  };

  return (
    <FormSection title="Create a project">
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
          label="Description"
          name="description"
          value={description}
          onChange={(value) => changed(() => setDescription(value))}
          error={errors.description}
          maxLength={1000}
          multiline
        />
        <FormError
          error={create.error}
          fields={["name", "slug", "description"]}
        />
        <SubmitButton pending={create.isPending}>Create project</SubmitButton>
        <Announcement message={created} />
      </form>
    </FormSection>
  );
}
