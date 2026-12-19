/** The invitation token in an address's fragment, as in `#token=...`, or null. */
export function tokenInFragment(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token");
  return token && /^[\w-]{43}$/.test(token) ? token : null;
}

/**
 * Takes the token out of the address bar and out of this history entry, so that it cannot be
 * bookmarked, shared by copying the address, or found by going back (ADR-0005, invitation links).
 */
export function takeTokenFromAddress(): string | null {
  const token = tokenInFragment(window.location.hash);
  if (window.location.hash)
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
  return token;
}
