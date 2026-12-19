import type { QueryClient } from "@tanstack/react-query";
import { keys } from "./query-keys.ts";

/**
 * Leaves an organization: aborts its requests still in flight, then removes everything cached for
 * it. Call it before showing another organization, so that none of this one's data can appear there.
 */
export async function leaveOrganization(
  client: QueryClient,
  organizationId: string,
): Promise<void> {
  const queryKey = keys.organization(organizationId);
  await client.cancelQueries({ queryKey });
  client.removeQueries({ queryKey });
  // Finished changes keep what they created; forms belong to one organization's pages.
  const mutations = client.getMutationCache();
  for (const mutation of mutations.getAll())
    if (mutation.state.status !== "pending") mutations.remove(mutation);
}

/** Removes everything the browser holds about the user, for example when the session ends. */
export function forgetEverything(client: QueryClient): void {
  void client.cancelQueries();
  client.removeQueries({
    predicate: (query) => query.queryKey[0] !== "session",
  });
  client.getMutationCache().clear();
}

interface SessionData {
  readonly signedIn: boolean;
  readonly user?: {
    readonly name: string | null;
    readonly email: string | null;
  };
}

/**
 * Forgets everything cached when the signed-in user changes, for example after signing out and in
 * as someone else in another tab. Returns a function that stops watching.
 */
export function forgetOnUserChange(client: QueryClient): () => void {
  let identity: string | undefined;
  return client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.query.queryKey[0] !== "session")
      return;
    const data = event.query.state.data as SessionData | undefined;
    if (!data) return;
    const current = data.signedIn
      ? JSON.stringify([data.user?.email, data.user?.name])
      : "";
    if (identity !== undefined && identity !== current)
      forgetEverything(client);
    identity = current;
  });
}
