"use client";

import type { Environment, Service, System } from "@continuityos/api-client";
import { useQuery } from "@tanstack/react-query";
import { callApi } from "../client/api.ts";
import { allPages, LARGEST_PAGE } from "../client/paging.ts";
import { keys } from "../client/query-keys.ts";
import { EnvironmentBadge } from "../components/badges.tsx";
import { useOrganization } from "./organization-shell.tsx";

/** Every system and environment of the organization, for menus and for names. */
interface Places {
  readonly systems: readonly System[];
  readonly environments: readonly Environment[];
}

export function usePlaces() {
  const organizationId = useOrganization().id;
  return useQuery({
    queryKey: keys.places(organizationId),
    queryFn: async ({ signal }): Promise<Places> => {
      const path = { organizationId };
      const [systems, environments] = await Promise.all([
        allPages((cursor) =>
          callApi("listSystems", {
            path,
            query: { limit: LARGEST_PAGE, cursor },
            signal,
          }),
        ),
        allPages((cursor) =>
          callApi("listEnvironments", {
            path,
            query: { limit: LARGEST_PAGE, cursor },
            signal,
          }),
        ),
      ]);
      return { systems, environments };
    },
  });
}

/** Every service linked to an environment. Reads nothing while `wanted` is false. */
export function useServicesIn(environmentId: string, wanted: boolean) {
  const organizationId = useOrganization().id;
  return useQuery({
    queryKey: keys.servicesIn(organizationId, environmentId),
    queryFn: ({ signal }): Promise<Service[]> =>
      allPages((cursor) =>
        callApi("listServices", {
          path: { organizationId },
          query: { environmentId, limit: LARGEST_PAGE, cursor },
          signal,
        }),
      ),
    enabled: wanted,
  });
}

/** The options of a menu of environments, grouped by system, because their names repeat. */
export function EnvironmentOptions({
  places,
  activeOnly = false,
}: {
  places: Places;
  /** Leaves out archived systems, which take nothing new. */
  activeOnly?: boolean;
}) {
  return places.systems
    .filter((system) => !activeOnly || system.status === "active")
    .map((system) => {
      const own = places.environments.filter(
        (item) => item.systemId === system.id,
      );
      if (own.length === 0) return null;
      return (
        <optgroup key={system.id} label={system.name}>
          {own.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name === item.kind
                ? item.name
                : `${item.name} (${item.kind})`}
            </option>
          ))}
        </optgroup>
      );
    });
}

/** "system / environment". A page is useful without the names, so until they are known this shows the ID. */
export function EnvironmentName({ environmentId }: { environmentId: string }) {
  const places = usePlaces();
  if (places.isPending) return null;
  const environment = places.data?.environments.find(
    (item) => item.id === environmentId,
  );
  if (!environment) return <span>Environment {environmentId}</span>;
  const system = places.data?.systems.find(
    (item) => item.id === environment.systemId,
  );
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <EnvironmentBadge kind={environment.kind} />
      <span>
        {system ? `${system.name} / ` : ""}
        {environment.name}
      </span>
    </span>
  );
}

/** A service's name, or its ID until that is known. */
export function ServiceName({
  environmentId,
  serviceId,
}: {
  environmentId: string;
  serviceId: string;
}) {
  const services = useServicesIn(environmentId, true);
  return (
    <>
      {services.data?.find((item) => item.id === serviceId)?.name ?? serviceId}
    </>
  );
}
