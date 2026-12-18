import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../app.ts";
import type { Actor } from "../../audit.ts";
import { currentUser } from "../../auth/authentication.ts";
import type { Config } from "../../config.ts";
import type { TenantDatabase } from "../../database.ts";
import { errorEnvelope } from "../../errors.ts";
import { type Idempotency, idempotencyHeaders } from "../../idempotency.ts";
import { type CursorSigner, pageQuery } from "../../pagination.ts";
import { organization } from "../organizations/routes.ts";
import {
  acceptInvitation,
  createInvitation,
  listInvitations,
  revokeInvitation,
} from "./invitations.ts";
import { listMembers, updateMember } from "./members.ts";

const ROLES = [
  "owner",
  "admin",
  "operator",
  "engineer",
  "viewer",
  "auditor",
] as const;
const INVITED_ROLES = ROLES.filter((role) => role !== "owner") as [
  "admin",
  "operator",
  "engineer",
  "viewer",
  "auditor",
];

const member = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    email: z.string().nullable(),
    displayName: z.string().nullable(),
    role: z.enum(ROLES),
    status: z.enum(["active", "disabled"]),
    joinedAt: z.iso.datetime(),
  })
  .meta({ id: "Member" });

const invitation = z
  .object({
    id: z.uuid(),
    email: z.string(),
    role: z.enum(INVITED_ROLES),
    status: z.enum(["pending", "accepted", "revoked", "expired"]),
    invitedBy: z.uuid(),
    expiresAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "Invitation" });

const organizationParams = z.object({ organizationId: z.uuid() });
const page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

const actorOf = (request: FastifyRequest): Actor => ({
  userId: currentUser(request).id,
  requestId: request.id,
});

export function registerMemberRoutes(
  app: App,
  {
    database,
    cursors,
    idempotency,
    config,
  }: {
    database: TenantDatabase;
    cursors: CursorSigner;
    idempotency: Idempotency;
    config: Config;
  },
): void {
  const base = "/organizations/:organizationId/members";

  app.get(
    base,
    {
      schema: {
        operationId: "listMembers",
        tags: ["members"],
        summary: "Members of an organization, in the order they joined",
        params: organizationParams,
        querystring: pageQuery.extend({ role: z.enum(ROLES).optional() }),
        response: { 200: page(member), default: errorEnvelope },
      },
    },
    (request) =>
      listMembers(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );

  app.patch(
    `${base}/:memberId`,
    {
      schema: {
        operationId: "updateMember",
        tags: ["members"],
        summary: "Change a member's role or status",
        description:
          "Only owners can make or change owners. The last active owner cannot step down.",
        params: organizationParams.extend({ memberId: z.uuid() }),
        body: z
          .strictObject({
            role: z.enum(ROLES).optional(),
            status: z.enum(["active", "disabled"]).optional(),
          })
          .refine(
            (body) => body.role !== undefined || body.status !== undefined,
            {
              message: "Set role, status or both",
            },
          ),
        response: { 200: member, default: errorEnvelope },
      },
    },
    (request) =>
      updateMember(
        database,
        actorOf(request),
        request.params.organizationId,
        request.params.memberId,
        request.body,
      ),
  );

  app.get(
    `${base}/invitations`,
    {
      schema: {
        operationId: "listInvitations",
        tags: ["members"],
        summary: "Invitations of an organization, newest first",
        params: organizationParams,
        querystring: pageQuery,
        response: { 200: page(invitation), default: errorEnvelope },
      },
    },
    (request) =>
      listInvitations(
        database,
        cursors,
        currentUser(request).id,
        request.params.organizationId,
        request.query,
      ),
  );

  app.post(
    `${base}/invitations`,
    {
      schema: {
        operationId: "createInvitation",
        tags: ["members"],
        summary: "Invite someone by email",
        description:
          "Returns `token` only once. Build the invitation link with the token in the URL fragment, so that it never reaches a server log. A repeated request returns the invitation without the token.",
        params: organizationParams,
        headers: idempotencyHeaders,
        body: z.strictObject({
          email: z.email().max(320),
          role: z.enum(INVITED_ROLES),
        }),
        response: {
          201: z.object({ invitation, token: z.string().optional() }),
          default: errorEnvelope,
        },
      },
    },
    async (request, reply) => {
      const { status, ...result } = await createInvitation(
        database,
        idempotency,
        actorOf(request),
        request.params.organizationId,
        request.body,
        {
          key: request.headers["idempotency-key"],
          ttlHours: config.INVITATION_TTL_HOURS,
        },
      );
      if (result.token === undefined)
        reply.header("idempotent-replayed", "true");
      return reply.code(status).send(result);
    },
  );

  app.post(
    `${base}/invitations/:invitationId/revoke`,
    {
      schema: {
        operationId: "revokeInvitation",
        tags: ["members"],
        summary: "Revoke a pending invitation",
        params: organizationParams.extend({ invitationId: z.uuid() }),
        response: { 200: invitation, default: errorEnvelope },
      },
    },
    (request) =>
      revokeInvitation(
        database,
        actorOf(request),
        request.params.organizationId,
        request.params.invitationId,
      ),
  );

  app.post(
    "/invitations/accept",
    {
      schema: {
        operationId: "acceptInvitation",
        tags: ["members"],
        summary: "Join an organization with an invitation token",
        description:
          "The signed-in user's verified email must match the invitation. Every refusal returns the same INVITATION_INVALID.",
        body: z.strictObject({ token: z.string().regex(/^[\w-]{43}$/) }),
        response: { 200: organization, default: errorEnvelope },
      },
    },
    (request) =>
      acceptInvitation(
        database,
        { ...actorOf(request), verifiedEmail: currentUser(request).email },
        request.body.token,
      ),
  );
}
