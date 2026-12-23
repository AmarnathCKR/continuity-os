import Link from "next/link";
import type { ReactNode, Ref } from "react";

export interface Crumb {
  readonly label: string;
  readonly href?: string;
}

/** Where the user is: organization, project, system. The last entry is the current page. */
export function Breadcrumbs({ items }: { items: readonly Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb" className="mt-4 text-sm">
      <ol className="flex flex-wrap gap-2 text-slate-600">
        {items.map((item, index) => (
          <li key={item.href ?? item.label} className="flex gap-2">
            {index > 0 && <span aria-hidden="true">/</span>}
            {item.href ? (
              <Link href={item.href} className="text-blue-800 underline">
                {item.label}
              </Link>
            ) : (
              <span aria-current="page" className="text-slate-900">
                {item.label}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

export function Section({
  title,
  titleRef,
  children,
}: {
  title: string;
  /** For a page that moves the focus here when what had it is gone. */
  titleRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  return (
    <section className="mt-8">
      <h2
        ref={titleRef}
        tabIndex={titleRef ? -1 : undefined}
        className="text-lg font-semibold outline-none"
      >
        {title}
      </h2>
      <div className="mt-3 space-y-4">{children}</div>
    </section>
  );
}

export function LoadMore({
  hasMore,
  loading,
  onClick,
}: {
  hasMore: boolean;
  loading: boolean;
  onClick: () => void;
}) {
  if (!hasMore) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={loading}
      className="rounded-md border border-slate-300 bg-white px-3 py-1 text-sm hover:bg-slate-100"
    >
      {loading ? "Loading…" : "Load more"}
    </button>
  );
}

/** Announces a completed change to screen readers and shows it briefly. */
export function Announcement({ message }: { message: string }) {
  return (
    <p role="status" aria-live="polite" className="text-sm text-emerald-800">
      {message}
    </p>
  );
}
