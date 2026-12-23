"use client";

import type { Organization } from "@continuityos/api-client";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, type ReactNode, useContext } from "react";
import { callApi } from "../client/api.ts";
import { keys } from "../client/query-keys.ts";
import { canManageCredentials, canReadEvents } from "../client/roles.ts";
import { useIdParam } from "../client/route.ts";
import { Loading, NotFound, QueryFailure } from "../components/states.tsx";
import { AppHeader } from "./header.tsx";

const OrganizationContext = createContext<Organization | null>(null);

/** The organization being shown. Only inside `OrganizationShell`. */
export function useOrganization(): Organization {
  const organization = useContext(OrganizationContext);
  if (!organization) throw new Error("useOrganization needs OrganizationShell");
  return organization;
}

/** Header, organization name and role for every page of one organization. */
export function OrganizationShell({ children }: { children: ReactNode }) {
  const organizationId = useIdParam("organizationId");
  return (
    <>
      <AppHeader organizationId={organizationId ?? undefined} />
      <main className="mx-auto max-w-5xl px-4 py-6">
        {organizationId ? (
          <OrganizationContent organizationId={organizationId}>
            {children}
          </OrganizationContent>
        ) : (
          <NotFound what="This organization" />
        )}
      </main>
    </>
  );
}

function OrganizationContent({
  organizationId,
  children,
}: {
  organizationId: string;
  children: ReactNode;
}) {
  const organization = useQuery({
    queryKey: keys.organizationDetails(organizationId),
    queryFn: ({ signal }) =>
      callApi("getOrganization", { path: { organizationId }, signal }),
  });
  if (organization.isPending) return <Loading label="Loading organization…" />;
  if (organization.isError)
    return (
      <QueryFailure
        error={organization.error}
        what="this organization"
        onRetry={() => void organization.refetch()}
      />
    );
  return (
    <OrganizationContext value={organization.data}>
      <p className="text-sm text-slate-600">
        <span className="font-medium text-slate-900">
          {organization.data.name}
        </span>{" "}
        · your role: {organization.data.role}
      </p>
      <JoinedNotice organization={organization.data} />
      <OrganizationNavigation organization={organization.data} />
      {children}
    </OrganizationContext>
  );
}

function OrganizationNavigation({
  organization,
}: {
  organization: Organization;
}) {
  const pathname = usePathname();
  const base = `/organizations/${organization.id}`;
  const sections = [
    ...(canReadEvents(organization.role)
      ? [
          { label: "Events", href: `${base}/events` },
          { label: "Correlations", href: `${base}/correlations` },
        ]
      : []),
    { label: "Members", href: `${base}/members` },
    ...(canManageCredentials(organization.role)
      ? [{ label: "Agent credentials", href: `${base}/agent-credentials` }]
      : []),
  ].map((item) => ({ ...item, current: pathname.startsWith(item.href) }));
  // Project and system pages belong to the first one.
  const items = [
    {
      label: "Projects",
      href: base,
      current: !sections.some((item) => item.current),
    },
    ...sections,
  ];
  return (
    <nav
      aria-label="Organization sections"
      className="mt-3 border-b border-slate-200"
    >
      <ul className="flex flex-wrap gap-x-4">
        {items.map((item) => (
          <li key={item.href}>
            <Link
              href={item.href}
              aria-current={item.current ? "page" : undefined}
              className={`inline-block border-b-2 px-1 pb-2 text-sm font-medium ${item.current ? "border-blue-700 text-blue-800" : "border-transparent text-slate-600 hover:text-slate-900"}`}
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * After accepting an invitation, says plainly which organization the user joined and with which
 * role, because the invitation page could not name it beforehand.
 */
function JoinedNotice({ organization }: { organization: Organization }) {
  const joined = useSearchParams().get("joined") === "1";
  if (!joined) return null;
  return (
    <p
      role="status"
      className="mt-3 rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900"
    >
      You joined {organization.name} as {organization.role}. If you did not
      expect to join it, ask one of its owners to remove you.
    </p>
  );
}
