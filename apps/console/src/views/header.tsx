"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useId, useState } from "react";
import { callApi } from "../client/api.ts";
import { keys } from "../client/query-keys.ts";
import { useSignOut, useUser } from "../client/session.tsx";

/** Organizations the switcher lists. The home page lists them all, page by page. */
const SWITCHER_LIMIT = 100;

export function useMyOrganizations() {
  return useQuery({
    queryKey: keys.myOrganizations,
    queryFn: ({ signal }) =>
      callApi("listMyOrganizations", {
        query: { limit: SWITCHER_LIMIT },
        signal,
      }),
  });
}

export function AppHeader({
  organizationId,
}: {
  organizationId?: string | undefined;
}) {
  const user = useUser();
  const { signOut, pending, failed } = useSignOut();
  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-4 px-4 py-3">
        <Link href="/" className="text-lg font-semibold">
          ContinuityOS
        </Link>
        {organizationId && <OrganizationSwitcher current={organizationId} />}
        <div className="ml-auto flex items-center gap-3 text-sm">
          <span>
            Signed in as <span data-testid="user-name">{user.name}</span>
          </span>
          <button
            type="button"
            onClick={() => void signOut()}
            aria-disabled={pending}
            className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100"
          >
            {pending ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </div>
      {failed && (
        <p
          role="alert"
          className="mx-auto max-w-5xl px-4 pb-3 text-sm text-red-800"
        >
          Sign-out did not complete. You are still signed in. Please try again.
        </p>
      )}
    </header>
  );
}

/**
 * A native select with a button. Choosing does not switch yet: arrow keys change a closed select's
 * value at once, and switching on every change would move keyboard users through each organization
 * on the way (WCAG 3.2.2).
 */
function OrganizationSwitcher({ current }: { current: string }) {
  const router = useRouter();
  const organizations = useMyOrganizations();
  // Shared with the organization shell, so this costs no extra request.
  const details = useQuery({
    queryKey: keys.organizationDetails(current),
    queryFn: ({ signal }) =>
      callApi("getOrganization", { path: { organizationId: current }, signal }),
  });
  const selectId = useId();
  const [chosen, setChosen] = useState(current);
  useEffect(() => setChosen(current), [current]);
  const items = organizations.data?.items ?? [];
  const options =
    details.data && !items.some((item) => item.id === current)
      ? [details.data, ...items]
      : items;
  if (!options.some((item) => item.id === current)) return null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (chosen !== current) router.push(`/organizations/${chosen}`);
  };
  return (
    <form onSubmit={submit} className="flex items-center gap-2 text-sm">
      {/* A label of its own, so the select's accessible name is just "Organization". */}
      <label htmlFor={selectId} className="text-slate-600">
        Organization
      </label>
      <select
        id={selectId}
        value={chosen}
        onChange={(event) => setChosen(event.target.value)}
        className="rounded-md border border-slate-300 bg-white px-2 py-1"
      >
        {options.map((organization) => (
          <option key={organization.id} value={organization.id}>
            {organization.name}
          </option>
        ))}
      </select>
      <button
        type="submit"
        className="rounded-md border border-slate-300 px-3 py-1 hover:bg-slate-100"
      >
        Switch
      </button>
    </form>
  );
}
