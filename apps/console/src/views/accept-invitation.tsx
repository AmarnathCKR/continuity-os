"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ApiError, callApi } from "../client/api.ts";
import { takeTokenFromAddress } from "../client/invitation-link.ts";
import { keys } from "../client/query-keys.ts";
import { useSession } from "../client/session.tsx";
import { ErrorNotice, Loading } from "../components/states.tsx";

const INVALID =
  "This invitation cannot be used. It may have expired, been revoked or used already, or be meant for another email address. Ask the person who invited you for a new link.";

/**
 * Opens an invitation link. The token is taken from the address's fragment at once and kept only in
 * memory. Signed in, the page accepts it through the API; signed out, it posts it to the console
 * server, which signs the user in and accepts it (ADR-0005, invitation links).
 */
export function AcceptInvitationView() {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [outcome, setOutcome] = useState<string | null>(null);
  const taken = useRef(false);
  useEffect(() => {
    // Once only: the address no longer holds the token after the first time.
    if (taken.current) return;
    taken.current = true;
    setOutcome(new URLSearchParams(window.location.search).get("outcome"));
    setToken(takeTokenFromAddress());
  }, []);

  if (outcome === "invalid")
    return <Card title="Invitation not accepted">{INVALID}</Card>;
  if (outcome === "unavailable")
    return (
      <Card title="Invitation not accepted">
        The service was unavailable, so the invitation was not accepted. Open
        the invitation link again in a few minutes.
      </Card>
    );
  if (token === undefined) return <Loading label="Opening the invitation…" />;
  if (token === null)
    return (
      <Card title="Incomplete invitation link">
        This page opens invitation links, but the link was incomplete. Copy the
        whole link from the invitation and open it again.
      </Card>
    );
  return <Accept token={token} />;
}

function Accept({ token }: { token: string }) {
  const session = useSession();
  const client = useQueryClient();
  const router = useRouter();
  const accept = useMutation({
    mutationFn: (csrfToken: string) =>
      callApi("acceptInvitation", { body: { token }, csrfToken }),
    onSuccess: (organization) => {
      void client.invalidateQueries({ queryKey: keys.myOrganizations });
      router.replace(`/organizations/${organization.id}?joined=1`);
    },
  });

  if (session.isPending) return <Loading label="Checking your session…" />;
  if (session.isError)
    return (
      <ErrorNotice
        error={session.error}
        onRetry={() => void session.refetch()}
      />
    );
  const { signedIn, csrfToken, user } = session.data;
  if (!signedIn || !csrfToken)
    return (
      <Card title="You have been invited to ContinuityOS">
        <p>
          Sign in with the account for the email address the invitation was sent
          to.
        </p>
        {/* A form post, so the token travels in the request body, never in an address. */}
        <form method="post" action="/auth/invitation" className="mt-6">
          <input type="hidden" name="token" value={token} />
          <button
            type="submit"
            className="rounded-md bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800"
          >
            Sign in to accept
          </button>
        </form>
      </Card>
    );

  const refused =
    accept.error instanceof ApiError &&
    accept.error.code === "INVITATION_INVALID";
  return (
    <Card title="Accept the invitation">
      <p>
        You are signed in as {user?.name ?? user?.email ?? "an account"}
        {user?.email ? ` (${user.email})` : ""}. Accepting adds you to the
        organization that invited you.
      </p>
      {refused ? (
        <p role="alert" className="mt-4 text-red-800">
          {INVALID} If it was sent to another address, sign out and open the
          link again.
        </p>
      ) : (
        accept.error && (
          <div className="mt-4">
            <ErrorNotice error={accept.error} />
          </div>
        )
      )}
      {!refused && (
        <button
          type="button"
          onClick={() => {
            if (!accept.isPending) accept.mutate(csrfToken);
          }}
          aria-disabled={accept.isPending}
          className="mt-6 rounded-md bg-blue-700 px-4 py-2 font-medium text-white hover:bg-blue-800 aria-disabled:opacity-60"
        >
          {accept.isPending ? "Accepting…" : "Accept invitation"}
        </button>
      )}
    </Card>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto mt-24 max-w-lg rounded-lg border border-slate-200 bg-white p-8 shadow-sm">
      <h1 className="text-2xl font-semibold">{title}</h1>
      <div className="mt-3 text-slate-700">{children}</div>
      <p className="mt-6 text-sm">
        <Link href="/" className="text-blue-800 underline">
          Go to ContinuityOS
        </Link>
      </p>
    </main>
  );
}
