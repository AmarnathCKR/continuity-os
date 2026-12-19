"use client";

import Link from "next/link";
import { callApi } from "../client/api.ts";
import { PAGE_SIZE, usePagedList } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import { LoadMore } from "../components/layout.tsx";
import { Empty, ErrorNotice, Loading } from "../components/states.tsx";
import { AppHeader } from "./header.tsx";

/** Lists the user's organizations to choose from, or leads to creating the first. */
export function HomeView() {
  const organizations = usePagedList(
    keys.myOrganizationPages,
    (cursor, signal) =>
      callApi("listMyOrganizations", {
        query: { limit: PAGE_SIZE, cursor },
        signal,
      }),
  );
  return (
    <>
      <AppHeader />
      <main className="mx-auto max-w-5xl px-4 py-6">
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-semibold">Your organizations</h1>
          <Link
            href="/organizations/new"
            className="rounded-md bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800"
          >
            Create organization
          </Link>
        </div>
        <div className="mt-6">
          {organizations.isPending ? (
            <Loading label="Loading your organizations…" />
          ) : organizations.isError ? (
            <ErrorNotice
              error={organizations.error}
              onRetry={() => void organizations.refetch()}
            />
          ) : organizations.items.length === 0 ? (
            <Empty>
              You are not a member of any organization yet. Create one, or open
              an invitation link you received.
            </Empty>
          ) : (
            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
              {organizations.items.map((organization) => (
                <li key={organization.id}>
                  <Link
                    href={`/organizations/${organization.id}`}
                    className="flex justify-between px-4 py-3 hover:bg-slate-50"
                  >
                    <span className="font-medium">{organization.name}</span>
                    <span className="text-sm text-slate-600">
                      {organization.role}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-3">
            <LoadMore
              hasMore={organizations.hasNextPage}
              loading={organizations.isFetchingNextPage}
              onClick={() => void organizations.fetchNextPage()}
            />
          </div>
        </div>
      </main>
    </>
  );
}
