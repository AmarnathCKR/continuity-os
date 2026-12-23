import { randomBytes, randomUUID } from "node:crypto";
import {
  type AgentCredential,
  type ApiErrorBody,
  type Correlation,
  type Environment,
  type Invitation,
  type ListedEvent,
  type Member,
  OPERATIONS,
  type OperationId,
  type Organization,
  type Project,
  type Service,
  type System,
} from "@continuityos/api-client";
import type { Page, Route } from "@playwright/test";

/**
 * A stand-in for the console server's session and API routes, inside the browser test. Answers are
 * typed with the generated API types, so they cannot drift from docs/api/openapi.json. Used for
 * states that the real API cannot be made to show on demand: slow, failing or refused requests.
 */
export interface RecordedCall {
  readonly operation: OperationId;
  readonly path: Record<string, string>;
  readonly query: URLSearchParams;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** `lose` performs the request and then drops the answer, as a broken connection does. */
type Reply =
  | {
      readonly status: number;
      readonly json?: unknown;
      /** JSON text, where `json` would round its numbers. */
      readonly body?: string;
    }
  | "abort"
  | "hold"
  | "lose";

/** A list filter that was not given matches everything. */
const matches = (value: string, wanted: string | null) =>
  wanted === null || value === wanted;

export const CSRF_TOKEN = "csrf-token-for-tests";

const ROUTES = (Object.keys(OPERATIONS) as OperationId[]).map((operation) => {
  const { method, path } = OPERATIONS[operation];
  const names: string[] = [];
  const pattern = new RegExp(
    `^${path.replaceAll(/\{(\w+)\}/g, (_, name: string) => {
      names.push(name);
      return "([^/]+)";
    })}$`,
  );
  return { operation, method, pattern, names };
});

const now = "2026-12-19T09:00:00.000Z";

export class FakeApi {
  signedIn = true;
  user = { name: "Alice Example", email: "alice@example.test" };
  /** Changes when the session is replaced, as by signing in again in another tab. */
  csrfToken = CSRF_TOKEN;
  readonly organizations: Organization[] = [];
  readonly projects: Project[] = [];
  readonly systems: System[] = [];
  readonly environments: Environment[] = [];
  readonly services: Service[] = [];
  readonly members: Member[] = [];
  readonly invitations: Invitation[] = [];
  readonly credentials: AgentCredential[] = [];
  readonly events: ListedEvent[] = [];
  readonly correlations: Correlation[] = [];
  /** The `data` of events by record ID, as JSON text, so that its numbers stay exact. */
  readonly data = new Map<string, string>();
  /** The signed-in user's ID, as GET /me returns it. */
  readonly me = randomUUID();
  /** Invitation tokens, which the API never returns again. */
  readonly #tokens = new Map<string, string>();
  readonly calls: RecordedCall[] = [];
  /** Requests answered differently, once each, in order. */
  readonly #overrides: {
    operation: OperationId;
    organizationId?: string;
    reply: Reply;
  }[] = [];
  readonly #held: (() => void)[] = [];
  /** Credentials by the idempotency key that created them. */
  readonly #created = new Map<string, AgentCredential>();
  /** organizationId for every project, system, environment and service. */
  readonly #owner = new Map<string, string>();

  addOrganization(name: string, role: Organization["role"] = "owner") {
    const organization: Organization = {
      id: randomUUID(),
      name,
      slug: name.toLowerCase().replaceAll(/\W+/g, "-"),
      status: "active",
      role,
      createdAt: now,
      updatedAt: now,
    };
    this.organizations.push(organization);
    return organization;
  }

  addMember(
    organizationId: string,
    name: string,
    role: Member["role"],
    userId: string = randomUUID(),
  ) {
    const member: Member = {
      id: randomUUID(),
      userId,
      email: `${name.toLowerCase()}@example.test`,
      displayName: name,
      role,
      status: "active",
      joinedAt: now,
    };
    this.members.push(member);
    this.#owner.set(member.id, organizationId);
    return member;
  }

  /** A pending invitation and the token of its link. */
  addInvitation(
    organizationId: string,
    email: string,
    role: Invitation["role"],
  ) {
    const invitation: Invitation = {
      id: randomUUID(),
      email,
      role,
      status: "pending",
      invitedBy: this.me,
      expiresAt: "2026-12-22T09:00:00.000Z",
      createdAt: now,
    };
    this.invitations.push(invitation);
    this.#owner.set(invitation.id, organizationId);
    const token = randomBytes(32).toString("base64url");
    this.#tokens.set(token, invitation.id);
    return { invitation, token };
  }

  addProject(organizationId: string, name: string) {
    const project: Project = {
      id: randomUUID(),
      name,
      slug: name.toLowerCase().replaceAll(/\W+/g, "-"),
      description: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    this.projects.push(project);
    this.#owner.set(project.id, organizationId);
    return project;
  }

  addSystem(organizationId: string, projectId: string, name: string) {
    const system: System = {
      id: randomUUID(),
      projectId,
      name,
      slug: name.toLowerCase().replaceAll(/\W+/g, "-"),
      owner: null,
      tags: [],
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    this.systems.push(system);
    this.#owner.set(system.id, organizationId);
    return system;
  }

  addEnvironment(
    organizationId: string,
    systemId: string,
    name: string,
    kind: Environment["kind"] = "sandbox",
  ) {
    const environment: Environment = {
      id: randomUUID(),
      systemId,
      name,
      kind,
      regionLabel: null,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    this.environments.push(environment);
    this.#owner.set(environment.id, organizationId);
    return environment;
  }

  addService(
    organizationId: string,
    systemId: string,
    name: string,
    environmentIds: string[],
  ) {
    const service: Service = {
      id: randomUUID(),
      systemId,
      name,
      owner: null,
      tags: [],
      environmentIds,
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    this.services.push(service);
    this.#owner.set(service.id, organizationId);
    return service;
  }

  addCredential(
    organizationId: string,
    environmentId: string,
    name: string,
    changes: Partial<AgentCredential> = {},
  ) {
    const credential: AgentCredential = {
      id: randomUUID(),
      name,
      environmentId,
      serviceId: null,
      scopes: ["events:write"],
      status: "active",
      expiresAt: "2027-03-19T09:00:00.000Z",
      createdBy: this.me,
      createdAt: now,
      revokedAt: null,
      revokedBy: null,
      ...changes,
    };
    this.credentials.unshift(credential);
    this.#owner.set(credential.id, organizationId);
    return credential;
  }

  /** An event that Shop's checkout sent, unless `changes` says otherwise. */
  addEvent(
    organizationId: string,
    environmentId: string,
    type: string,
    time: string,
    changes: Partial<ListedEvent> = {},
    data = "{}",
  ) {
    const event = {
      specversion: "1.0",
      id: `e-${this.events.length + 1}`,
      source: "/checkout",
      type,
      time,
      correlationid: "order-1",
      tenantid: organizationId,
      projectid: randomUUID(),
      systemid: randomUUID(),
      environmentid: environmentId,
      cosrecordid: randomUUID(),
      cosreceivedtime: now,
      cosclockskew: false,
      ...changes,
    } as ListedEvent;
    this.events.push(event);
    this.data.set(event.cosrecordid, data);
    return event;
  }

  /** The next matching request gets this reply instead of the normal one. */
  override(operation: OperationId, reply: Reply, organizationId?: string) {
    this.#overrides.push({
      operation,
      reply,
      ...(organizationId && { organizationId }),
    });
  }

  /**
   * Lets every held request continue normally. Waits until at least one is held, because a page can
   * show its loading state before its request reaches this stand-in.
   */
  async release() {
    for (let waited = 0; this.#held.length === 0; waited += 20) {
      if (waited > 5_000) throw new Error("No request is being held");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    for (const resume of this.#held.splice(0)) resume();
  }

  callsTo(operation: OperationId) {
    return this.calls.filter((call) => call.operation === operation);
  }

  async install(page: Page) {
    await page.route("**/auth/session", (route) =>
      route.fulfill({
        json: this.signedIn
          ? {
              signedIn: true,
              user: this.user,
              csrfToken: this.csrfToken,
            }
          : { signedIn: false },
      }),
    );
    await page.route("**/api/v1/**", (route) => this.#handle(route));
  }

  async #handle(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const match = ROUTES.map((candidate) => ({
      candidate,
      values: candidate.pattern.exec(url.pathname),
    })).find(
      ({ candidate, values }) =>
        values && candidate.method === request.method(),
    );
    if (!match?.values)
      return route.fulfill(error(404, "NOT_FOUND", "No such operation."));
    const path = Object.fromEntries(
      match.candidate.names.map((name, index) => [
        name,
        match.values?.[index + 1] ?? "",
      ]),
    );
    const call: RecordedCall = {
      operation: match.candidate.operation,
      path,
      query: url.searchParams,
      headers: request.headers(),
      body: request.postDataJSON() as unknown,
    };
    this.calls.push(call);

    // Like the console server, check the session and CSRF token before anything else.
    if (!this.signedIn)
      return route.fulfill(
        error(401, "UNAUTHENTICATED", "Sign in to continue."),
      );
    if (
      request.method() !== "GET" &&
      call.headers["x-csrf-token"] !== this.csrfToken
    )
      return route.fulfill(
        error(
          403,
          "CSRF_CHECK_FAILED",
          "The request did not come from the console.",
        ),
      );

    let override = this.#takeOverride(call);
    if (override === "hold") {
      await new Promise<void>((resume) => this.#held.push(resume));
      // Released, it can still fail, if the test asked for that after holding it.
      override = this.#takeOverride(call);
    }
    if (override === "abort") return route.abort("failed");
    if (typeof override === "object") return route.fulfill(override);

    const reply = this.#answer(call);
    if (override === "lose") return route.abort("failed");
    // The browser may have cancelled a held request meanwhile; then there is no one to answer.
    await route
      .fulfill({ contentType: "application/json", ...reply })
      .catch(() => {});
  }

  #takeOverride(call: RecordedCall): Reply | undefined {
    const index = this.#overrides.findIndex(
      (item) =>
        item.operation === call.operation &&
        (!item.organizationId ||
          item.organizationId === call.path.organizationId),
    );
    return index >= 0 ? this.#overrides.splice(index, 1)[0]?.reply : undefined;
  }

  #answer(call: RecordedCall): {
    status: number;
    json?: unknown;
    body?: string;
  } {
    const org = call.path.organizationId ?? "";
    const owned = <T extends { id: string }>(items: T[]) =>
      items.filter((item) => this.#owner.get(item.id) === org);
    const page = <T>(items: T[]) => ({
      status: 200,
      json: { items, nextCursor: null },
    });
    const found = <T>(item: T | undefined) =>
      item
        ? { status: 200, json: item }
        : error(404, "NOT_FOUND", "Not found.");
    const body = call.body as Record<string, unknown>;

    switch (call.operation) {
      case "listMyOrganizations":
        return page(this.organizations);
      case "getOrganization":
        return found(this.organizations.find((item) => item.id === org));
      case "createOrganization": {
        const created = this.addOrganization(String(body.name));
        return { status: 201, json: { ...created, slug: body.slug } };
      }
      case "listProjects":
        return page(owned(this.projects));
      case "getProject":
        return found(
          owned(this.projects).find((item) => item.id === call.path.projectId),
        );
      case "createProject":
        return { status: 201, json: this.addProject(org, String(body.name)) };
      case "listSystems":
        return page(
          owned(this.systems).filter((item) =>
            matches(item.projectId, call.query.get("projectId")),
          ),
        );
      case "getSystem":
        return found(
          owned(this.systems).find((item) => item.id === call.path.systemId),
        );
      case "createSystem": {
        const system = this.addSystem(
          org,
          String(body.projectId),
          String(body.name),
        );
        Object.assign(system, { owner: body.owner, tags: body.tags });
        return { status: 201, json: system };
      }
      case "listEnvironments":
        return page(
          owned(this.environments).filter((item) =>
            matches(item.systemId, call.query.get("systemId")),
          ),
        );
      case "createEnvironment": {
        const environment = this.addEnvironment(
          org,
          String(body.systemId),
          String(body.name),
          body.kind as Environment["kind"],
        );
        environment.regionLabel =
          (body.regionLabel as string | undefined) ?? null;
        return { status: 201, json: environment };
      }
      case "listServices": {
        const environmentId = call.query.get("environmentId");
        return page(
          owned(this.services).filter(
            (item) =>
              matches(item.systemId, call.query.get("systemId")) &&
              (environmentId === null ||
                item.environmentIds.includes(environmentId)),
          ),
        );
      }
      case "createService": {
        const service: Service = {
          id: randomUUID(),
          systemId: String(body.systemId),
          name: String(body.name),
          owner: (body.owner as string | null) ?? null,
          tags: (body.tags as string[]) ?? [],
          environmentIds: (body.environmentIds as string[]) ?? [],
          status: "active",
          createdAt: now,
          updatedAt: now,
        };
        this.services.push(service);
        this.#owner.set(service.id, org);
        return { status: 201, json: service };
      }
      case "getCurrentUser":
        return {
          status: 200,
          json: {
            id: this.me,
            email: "alice@example.test",
            displayName: "Alice Example",
          },
        };
      case "listMembers":
        return page(owned(this.members));
      case "updateMember": {
        const member = owned(this.members).find(
          (item) => item.id === call.path.memberId,
        );
        if (!member) return error(404, "NOT_FOUND", "Not found.");
        const owners = owned(this.members).filter(
          (item) => item.role === "owner" && item.status === "active",
        );
        const stepsDown =
          member.role === "owner" &&
          ((body.role !== undefined && body.role !== "owner") ||
            body.status === "disabled");
        if (stepsDown && owners.length === 1)
          return error(
            409,
            "LAST_OWNER",
            "The organization needs another active owner first.",
          );
        Object.assign(member, body);
        return { status: 200, json: member };
      }
      case "listInvitations":
        return page(owned(this.invitations));
      case "createInvitation": {
        const { invitation, token } = this.addInvitation(
          org,
          String(body.email),
          body.role as Invitation["role"],
        );
        return { status: 201, json: { invitation, token } };
      }
      case "revokeInvitation": {
        const invitation = owned(this.invitations).find(
          (item) => item.id === call.path.invitationId,
        );
        if (!invitation) return error(404, "NOT_FOUND", "Not found.");
        invitation.status = "revoked";
        return { status: 200, json: invitation };
      }
      case "listAgentCredentials":
        return page(owned(this.credentials));
      case "createAgentCredential": {
        const key = call.headers["idempotency-key"] ?? "";
        const earlier = this.#created.get(key);
        if (earlier) return { status: 201, json: { credential: earlier } };
        const credential = this.addCredential(
          org,
          String(body.environmentId),
          String(body.name),
          { serviceId: (body.serviceId as string | undefined) ?? null },
        );
        this.#created.set(key, credential);
        const token = `cos_agent_${randomBytes(32).toString("base64url")}`;
        return { status: 201, json: { credential, token } };
      }
      case "revokeAgentCredential": {
        const credential = owned(this.credentials).find(
          (item) => item.id === call.path.credentialId,
        );
        if (!credential) return error(404, "NOT_FOUND", "Not found.");
        Object.assign(credential, {
          status: "revoked",
          revokedAt: now,
          revokedBy: this.me,
        });
        return { status: 200, json: credential };
      }
      case "listEvents": {
        const wanted = (name: string) => call.query.get(name);
        const [from, to] = [wanted("from"), wanted("to")];
        const found = this.events
          .filter(
            (item) =>
              item.tenantid === org &&
              matches(item.environmentid, wanted("environmentId")) &&
              matches(item.type, wanted("type")) &&
              matches(item.correlationid, wanted("correlationId")) &&
              (from === null || Date.parse(item.time) >= Date.parse(from)) &&
              (to === null || Date.parse(item.time) < Date.parse(to)),
          )
          .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
        return page(wanted("order") === "asc" ? found : found.reverse());
      }
      case "getEvent": {
        const event = this.events.find(
          (item) =>
            item.tenantid === org && item.cosrecordid === call.path.recordId,
        );
        if (!event) return error(404, "NOT_FOUND", "Not found.");
        const data = this.data.get(event.cosrecordid) ?? "{}";
        return {
          status: 200,
          body: `{"event":${JSON.stringify(event).slice(0, -1)},"data":${data}},"credentialId":"${this.me}"}`,
        };
      }
      case "listCorrelations":
        return page(this.correlations);
      case "acceptInvitation": {
        const id = this.#tokens.get(String(body.token));
        const invitation = this.invitations.find((item) => item.id === id);
        const organization = this.organizations.find(
          (item) => item.id === (id && this.#owner.get(id)),
        );
        if (invitation?.status !== "pending" || !organization)
          return error(
            400,
            "INVITATION_INVALID",
            "This invitation cannot be used.",
          );
        invitation.status = "accepted";
        // The user is now a member with the invited role.
        organization.role = invitation.role;
        return { status: 200, json: organization };
      }
      default:
        return error(404, "NOT_FOUND", "Not offered by the fake API.");
    }
  }
}

export function error(
  status: number,
  code: string,
  message: string,
  details?: ApiErrorBody["details"],
): { status: number; json: { error: ApiErrorBody } } {
  return {
    status,
    json: {
      error: {
        code,
        message,
        requestId: randomUUID(),
        ...(details && { details }),
      },
    },
  };
}
