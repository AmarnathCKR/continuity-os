"use client";

import { useQueryClient } from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";
import { leaveOrganization } from "../client/organizations.ts";
import { organizationInPath } from "../client/route.ts";

/**
 * Watches the address. When it leaves an organization, by the switcher, a link or the back button,
 * that organization's requests are aborted and its cached data removed. The next organization's
 * data has its own cache keys, so it never mixes with this one's.
 */
export function LeaveOrganizationOnNavigation() {
  const client = useQueryClient();
  const current = organizationInPath(usePathname());
  const previous = useRef(current);
  useEffect(() => {
    const left = previous.current;
    previous.current = current;
    if (left && left !== current) void leaveOrganization(client, left);
  }, [client, current]);
  return null;
}
