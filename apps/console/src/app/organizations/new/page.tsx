"use client";

import { RequireSession } from "../../../client/session.tsx";
import { CreateOrganizationView } from "../../../views/create-organization.tsx";

export default function NewOrganization() {
  return (
    <RequireSession>
      <CreateOrganizationView />
    </RequireSession>
  );
}
