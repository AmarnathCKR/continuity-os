"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useState,
} from "react";
import { ErrorNotice, Loading } from "../components/states.tsx";
import { ApiError } from "./api.ts";
import { forgetEverything } from "./organizations.ts";
import { keys } from "./query-keys.ts";

interface SessionResponse {
  readonly signedIn: boolean;
  readonly user?: {
    readonly name: string | null;
    readonly email: string | null;
  };
  readonly csrfToken?: string;
}

export interface SignedInUser {
  readonly name: string;
  readonly csrfToken: string;
}

const SessionContext = createContext<SignedInUser | null>(null);

async function fetchSession(signal: AbortSignal): Promise<SessionResponse> {
  const response = await fetch("/auth/session", { cache: "no-store", signal });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok)
    throw new ApiError(
      response.status,
      (body as { error?: ConstructorParameters<typeof ApiError>[1] })?.error ??
        {},
    );
  return body as SessionResponse;
}

/** The signed-in user. Only inside `RequireSession`. */
export function useUser(): SignedInUser {
  const user = useContext(SessionContext);
  if (!user) throw new Error("useUser needs RequireSession");
  return user;
}

/** Whether someone is signed in, for pages that also serve signed-out visitors. */
export function useSession() {
  return useQuery({
    queryKey: keys.session,
    queryFn: ({ signal }) => fetchSession(signal),
    // Checked again when the window regains focus, so that a sign-out or a different user in
    // another tab shows here too.
    staleTime: 60_000,
  });
}

/** Renders its children only for a signed-in user; otherwise offers sign-in. */
export function RequireSession({ children }: { children: ReactNode }) {
  const session = useSession();
  if (session.isPending) return <Loading label="Checking your session…" />;
  if (session.isError)
    return (
      <ErrorNotice
        error={session.error}
        onRetry={() => void session.refetch()}
      />
    );
  const { signedIn, user, csrfToken } = session.data;
  if (!signedIn || !csrfToken) return <SignInPrompt />;
  return (
    <SessionContext
      value={{ name: user?.name ?? user?.email ?? "you", csrfToken }}
    >
      {/* Another user, who signed in from another tab, starts with fresh pages: a component can still hold what
          the cache has forgotten, such as a token that is shown once. */}
      <Fragment key={JSON.stringify([user?.email, user?.name])}>
        {children}
      </Fragment>
    </SessionContext>
  );
}

function SignInPrompt() {
  // The page to return to: a local path only, which the server checks again.
  const returnTo =
    typeof window === "undefined"
      ? "/"
      : `${window.location.pathname}${window.location.search}`;
  return (
    <main className="mx-auto mt-24 max-w-md rounded-lg border border-slate-200 bg-white p-8 shadow-sm">
      <h1 className="text-2xl font-semibold">ContinuityOS</h1>
      <p className="mt-2 text-slate-600">
        Sign in to see your organizations and systems.
      </p>
      <a
        href={`/auth/login?returnTo=${encodeURIComponent(returnTo)}`}
        className="mt-6 inline-block rounded-md bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800"
      >
        Sign in
      </a>
    </main>
  );
}

/**
 * Ends the session here and at the identity provider. Data is forgotten only once the server has
 * ended the session; otherwise the user stays signed in and sees why.
 */
export function useSignOut() {
  const client = useQueryClient();
  const { csrfToken } = useUser();
  const [state, setState] = useState<"idle" | "pending" | "failed">("idle");
  const signOut = async () => {
    if (state === "pending") return;
    setState("pending");
    try {
      const response = await fetch("/auth/logout", {
        method: "POST",
        headers: { "x-csrf-token": csrfToken },
      });
      const body = (await response.json().catch(() => ({}))) as {
        redirectTo?: string;
      };
      if (!response.ok || !body.redirectTo) {
        // A replaced session's token is refused; fetch the current one for the next try.
        void client.invalidateQueries({ queryKey: keys.session });
        setState("failed");
        return;
      }
      forgetEverything(client);
      client.removeQueries({ queryKey: keys.session });
      window.location.assign(body.redirectTo);
    } catch {
      setState("failed");
    }
  };
  return { signOut, pending: state === "pending", failed: state === "failed" };
}
