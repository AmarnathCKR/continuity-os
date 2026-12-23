/**
 * Cache keys. Everything that belongs to an organization starts with ["organizations", id], so
 * leaving an organization can cancel and remove all of it at once, and no two organizations can
 * ever share an entry (task 11 acceptance).
 */
export const keys = {
  session: ["session"] as const,
  /** The switcher's first page. Invalidating it also invalidates the home page's full list. */
  myOrganizations: ["me", "organizations"] as const,
  myOrganizationPages: ["me", "organizations", "pages"] as const,
  /** The signed-in user's API record, which has their user ID. */
  me: ["me", "user"] as const,
  /** The prefix of everything cached for an organization. */
  organization: (organizationId: string) =>
    ["organizations", organizationId] as const,
  organizationDetails: (organizationId: string) =>
    ["organizations", organizationId, "details"] as const,
  projects: (organizationId: string) =>
    ["organizations", organizationId, "projects"] as const,
  project: (organizationId: string, projectId: string) =>
    ["organizations", organizationId, "project", projectId] as const,
  systems: (organizationId: string, projectId: string) =>
    ["organizations", organizationId, "systems", { projectId }] as const,
  system: (organizationId: string, systemId: string) =>
    ["organizations", organizationId, "system", systemId] as const,
  environments: (organizationId: string, systemId: string) =>
    ["organizations", organizationId, "environments", { systemId }] as const,
  services: (organizationId: string, systemId: string) =>
    ["organizations", organizationId, "services", { systemId }] as const,
  members: (organizationId: string) =>
    ["organizations", organizationId, "members"] as const,
  invitations: (organizationId: string) =>
    ["organizations", organizationId, "invitations"] as const,
  agentCredentials: (organizationId: string) =>
    ["organizations", organizationId, "agent-credentials"] as const,
  /** A list of events. Its filters and order make it another list. */
  events: (organizationId: string, query: Readonly<Record<string, string>>) =>
    ["organizations", organizationId, "events", query] as const,
  event: (organizationId: string, recordId: string) =>
    ["organizations", organizationId, "event", recordId] as const,
  correlations: (organizationId: string) =>
    ["organizations", organizationId, "correlations"] as const,
  /** Every system and environment. */
  places: (organizationId: string) =>
    ["organizations", organizationId, "places"] as const,
  /** The prefix of every list of services, by system or by environment. */
  allServices: (organizationId: string) =>
    ["organizations", organizationId, "services"] as const,
  /** Every service linked to an environment. */
  servicesIn: (organizationId: string, environmentId: string) =>
    ["organizations", organizationId, "services", { environmentId }] as const,
};
