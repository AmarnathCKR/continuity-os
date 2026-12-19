"use client";

import {
  MutationCache,
  QueryCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { ApiError } from "../client/api.ts";
import {
  forgetEverything,
  forgetOnUserChange,
} from "../client/organizations.ts";
import { keys } from "../client/query-keys.ts";
import { LeaveOrganizationOnNavigation } from "../views/leave-organization.tsx";

/** Requests that cannot succeed on a second try are not repeated. */
function shouldRetry(failures: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500)
    return false;
  return failures < 2;
}

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(() => {
    // When the session has ended, drop everything held about the user and show sign-in.
    const onError = (error: unknown) => {
      if (!(error instanceof ApiError)) return;
      if (error.signedOut) {
        forgetEverything(client);
        client.setQueryData(keys.session, { signedIn: false });
      }
      // The session was replaced, for example in another tab: fetch its CSRF token for the retry.
      if (error.code === "CSRF_CHECK_FAILED")
        void client.invalidateQueries({ queryKey: keys.session });
    };
    const client: QueryClient = new QueryClient({
      queryCache: new QueryCache({ onError }),
      mutationCache: new MutationCache({ onError }),
      defaultOptions: {
        queries: { retry: shouldRetry, staleTime: 30_000 },
      },
    });
    forgetOnUserChange(client);
    return client;
  });
  return (
    <QueryClientProvider client={client}>
      <LeaveOrganizationOnNavigation />
      {children}
    </QueryClientProvider>
  );
}
