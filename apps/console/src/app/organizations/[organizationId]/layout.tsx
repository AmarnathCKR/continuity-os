"use client";

import type { ReactNode } from "react";
import { RequireSession } from "../../../client/session.tsx";
import { OrganizationShell } from "../../../views/organization-shell.tsx";

export default function OrganizationLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <RequireSession>
      <OrganizationShell>{children}</OrganizationShell>
    </RequireSession>
  );
}
