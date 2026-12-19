"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import { callApi } from "../client/api.ts";
import { useIdempotencyKey } from "../client/idempotency.ts";
import { keys } from "../client/query-keys.ts";
import { suggestSlug } from "../client/registry.ts";
import { useUser } from "../client/session.tsx";
import {
  FormError,
  fieldErrors,
  SubmitButton,
  TextField,
} from "../components/forms.tsx";
import { AppHeader } from "./header.tsx";

export function CreateOrganizationView() {
  const { csrfToken } = useUser();
  const client = useQueryClient();
  const router = useRouter();
  const idempotency = useIdempotencyKey();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState<string | null>(null);
  const effectiveSlug = slug ?? suggestSlug(name);

  const create = useMutation({
    mutationFn: () =>
      callApi("createOrganization", {
        body: { name: name.trim(), slug: effectiveSlug },
        csrfToken,
        idempotencyKey: idempotency.key(),
      }),
    onSuccess: async (organization) => {
      idempotency.reset();
      await client.invalidateQueries({ queryKey: keys.myOrganizations });
      router.push(`/organizations/${organization.id}`);
    },
  });
  const errors = fieldErrors(create.error);
  const changed = (apply: () => void) => {
    apply();
    create.reset();
    idempotency.reset();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!create.isPending) create.mutate();
  };

  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-xl px-4 py-6">
        <h1 className="text-2xl font-semibold">Create an organization</h1>
        <p className="mt-1 text-slate-600">
          You become its owner. You can invite others afterwards.
        </p>
        <form onSubmit={submit} className="mt-6 space-y-4">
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
            hint="Lowercase letters, digits and hyphens. It cannot be changed later."
            required
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            maxLength={63}
          />
          <FormError error={create.error} fields={["name", "slug"]} />
          <SubmitButton pending={create.isPending}>
            Create organization
          </SubmitButton>
        </form>
      </main>
    </>
  );
}
