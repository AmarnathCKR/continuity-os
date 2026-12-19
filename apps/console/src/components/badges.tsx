import type { Environment } from "@continuityos/api-client";

const KIND_STYLES: Record<Environment["kind"], string> = {
  sandbox: "bg-emerald-100 text-emerald-900 border-emerald-300",
  development: "bg-sky-100 text-sky-900 border-sky-300",
  test: "bg-violet-100 text-violet-900 border-violet-300",
  staging: "bg-amber-100 text-amber-900 border-amber-300",
};

/** The environment kind in words, never by colour alone (specification 24.3). */
export function EnvironmentBadge({ kind }: { kind: Environment["kind"] }) {
  return (
    <span
      className={`inline-block rounded border px-2 py-0.5 text-xs font-semibold uppercase tracking-wide ${KIND_STYLES[kind]}`}
    >
      {kind}
    </span>
  );
}

export function ArchivedBadge({ status }: { status: "active" | "archived" }) {
  if (status === "active") return null;
  return (
    <span className="ml-2 inline-block rounded border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700">
      Archived
    </span>
  );
}
