"use client";

import { useEffect, useState } from "react";

type State =
  | { readonly kind: "loading" }
  | { readonly kind: "signed-out" }
  | {
      readonly kind: "signed-in";
      readonly name: string;
      readonly csrfToken: string;
    }
  | { readonly kind: "error"; readonly message: string };

interface SessionResponse {
  signedIn: boolean;
  user?: { name: string | null; email: string | null };
  csrfToken?: string;
}

/** Shows who is signed in. Talks only to this origin; it never sees a token. */
export function SessionStatus() {
  const [state, setState] = useState<State>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    fetch("/auth/session", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Status ${response.status}`);
        const body = (await response.json()) as SessionResponse;
        setState(
          body.signedIn && body.csrfToken
            ? {
                kind: "signed-in",
                name: body.user?.name ?? body.user?.email ?? "you",
                csrfToken: body.csrfToken,
              }
            : { kind: "signed-out" },
        );
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState({
            kind: "error",
            message: `Your session could not be checked. ${error instanceof Error ? error.message : ""}`,
          });
      });
    return () => controller.abort();
  }, []);

  const signOut = async (csrfToken: string) => {
    const response = await fetch("/auth/logout", {
      method: "POST",
      headers: { "x-csrf-token": csrfToken },
    });
    const body = (await response.json()) as { redirectTo?: string };
    window.location.assign(body.redirectTo ?? "/");
  };

  return (
    <section aria-live="polite">
      {state.kind === "loading" && <p>Checking your session…</p>}
      {state.kind === "signed-out" && (
        <p>
          <a href="/auth/login?returnTo=%2F">Sign in</a>
        </p>
      )}
      {state.kind === "signed-in" && (
        <p>
          Signed in as <span data-testid="user-name">{state.name}</span>.{" "}
          <button type="button" onClick={() => signOut(state.csrfToken)}>
            Sign out
          </button>
        </p>
      )}
      {state.kind === "error" && <p role="alert">{state.message}</p>}
    </section>
  );
}
