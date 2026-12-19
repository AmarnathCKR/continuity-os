import type { ReactNode } from "react";
import { ApiError } from "../client/api.ts";

export function Loading({ label }: { label: string }) {
  return (
    <p role="status" aria-live="polite" className="py-6 text-slate-600">
      {label}
    </p>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-md border border-dashed border-slate-300 p-6 text-center text-slate-600">
      {children}
    </p>
  );
}

/** A failure the user can do nothing about except retry. Shows the request ID for support. */
export function ErrorNotice({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry?: () => void;
}) {
  const known = error instanceof ApiError ? error : undefined;
  return (
    <div
      role="alert"
      className="rounded-md border border-red-300 bg-red-50 p-4 text-red-900"
    >
      <p className="font-medium">
        {known?.message ?? "Something went wrong. Please try again."}
      </p>
      {known?.requestId && (
        <p className="mt-1 text-sm">Reference: {known.requestId}</p>
      )}
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="mt-3 rounded-md border border-red-400 bg-white px-3 py-1 text-sm font-medium hover:bg-red-100"
        >
          Try again
        </button>
      )}
    </div>
  );
}

export function PermissionDenied({ what }: { what: string }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-amber-300 bg-amber-50 p-4 text-amber-900"
    >
      <p className="font-medium">You do not have permission to see {what}.</p>
      <p className="mt-1 text-sm">
        Ask an owner or admin of this organization if you need access.
      </p>
    </div>
  );
}

export function NotFound({ what }: { what: string }) {
  return (
    <div
      role="alert"
      className="rounded-md border border-slate-300 bg-white p-4"
    >
      <p className="font-medium">{what} was not found.</p>
      <p className="mt-1 text-sm text-slate-600">
        It may not exist, or it belongs to an organization you are not a member
        of.
      </p>
    </div>
  );
}

/** The right state for a failed read: permission denied, not found, or an error with a retry. */
export function QueryFailure({
  error,
  what,
  onRetry,
}: {
  error: unknown;
  what: string;
  onRetry: () => void;
}) {
  if (error instanceof ApiError && error.forbidden)
    return <PermissionDenied what={what} />;
  if (error instanceof ApiError && error.notFound)
    return <NotFound what={what.charAt(0).toUpperCase() + what.slice(1)} />;
  return <ErrorNotice error={error} onRetry={onRetry} />;
}
