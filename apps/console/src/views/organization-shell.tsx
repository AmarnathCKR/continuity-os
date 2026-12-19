"use client";

import type { Organization } from "@continuityos/api-client";
import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext } from "react";
import { callApi } from "../client/api.ts";
import { keys } from "../client/query-keys.ts";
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
      {children}
    </OrganizationContext>
  );
}
