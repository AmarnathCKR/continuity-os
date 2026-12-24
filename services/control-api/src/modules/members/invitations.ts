import { createHash, randomBytes } from "node:crypto";
import { sql } from "kysely";
import { type Actor, recordAudit } from "../../audit.ts";
import { authorizeRead, authorizeWrite } from "../../auth/authorization.ts";
import type { TenantDatabase, Tx } from "../../database.ts";
import type { Role } from "../../database-schema.ts";
import { AppError } from "../../errors.ts";
import type { Idempotency } from "../../idempotency.ts";
import { type CursorSigner, toPage } from "../../pagination.ts";
import {
  type Organization,
  toOrganization,
} from "../organizations/organizations.ts";

type InvitedRole = Exclude<Role, "owner">;

export interface Invitation {
  readonly id: string;
  readonly email: string;
  readonly role: InvitedRole;
  /** `expired` is shown as soon as the time passes, before anything updates the record. */
  readonly status: "pending" | "accepted" | "revoked" | "expired";
  readonly invitedBy: string;
  readonly expiresAt: string;
  readonly createdAt: string;
}

const COLUMNS = [
  "id",
  "email",
  "role",
  "status",
  "invited_by",
  "expires_at",
  "created_at",
  // Decided by PostgreSQL, whose clock set the time: this process's can differ from it.
  sql<boolean>`expires_at <= now()`.as("expired"),
] as const;

interface InvitationRow {
  id: string;
  email: string;
  role: InvitedRole;
  status: Invitation["status"];
  invited_by: string;
  expires_at: Date;
  created_at: Date;
  expired: boolean;
}

const toInvitation = (row: InvitationRow): Invitation => ({
  id: row.id,
  email: row.email,
  role: row.role,
  status: row.status === "pending" && row.expired ? "expired" : row.status,
  invitedBy: row.invited_by,
  expiresAt: row.expires_at.toISOString(),
  createdAt: row.created_at.toISOString(),
});

const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/**
 * Creates an invitation and returns its token, which exists nowhere else: only its hash is stored. A
 * replay of the request returns the invitation without the token. The token is never logged.
 */
export function createInvitation(
  database: TenantDatabase,
  idempotency: Idempotency,
  actor: Actor,
  organizationId: string,
  input: { email: string; role: InvitedRole },
  options: { key: string; ttlHours: number },
): Promise<{ invitation: Invitation; token?: string; status: number }> {
  const email = input.email.trim().toLowerCase();
  let token: string | undefined;
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "members:manage",
      lockOrganization: true,
    },
    async (tx) => {
      const result = await idempotency.run(
        tx,
        { tenantId: organizationId, userId: actor.userId },
        {
          key: options.key,
          operation: "createInvitation",
          input: { email, role: input.role },
        },
        async () => {
          const member = await tx
            .selectFrom("memberships")
            .innerJoin("users", "users.id", "memberships.user_id")
            .select("memberships.id")
            .where("memberships.tenant_id", "=", organizationId)
            .where("users.email", "=", email)
            .executeTakeFirst();
          if (member) throw new AppError("ALREADY_MEMBER");

          // An expired invitation no longer counts as the pending one for this email.
          await tx
            .updateTable("invitations")
            .set({ status: "expired", updated_at: new Date() })
            .where("tenant_id", "=", organizationId)
            .where("email", "=", email)
            .where("status", "=", "pending")
            .where("expires_at", "<=", sql<Date>`now()`)
            .execute();
          const pending = await tx
            .selectFrom("invitations")
            .select("id")
            .where("tenant_id", "=", organizationId)
            .where("email", "=", email)
            .where("status", "=", "pending")
            .executeTakeFirst();
          if (pending) throw new AppError("ALREADY_INVITED");

          token = randomBytes(32).toString("base64url");
          const row = await tx
            .insertInto("invitations")
            .values({
              tenant_id: organizationId,
              email,
              role: input.role,
              token_hash: hashToken(token),
              invited_by: actor.userId,
              expires_at: sql<Date>`now() + make_interval(hours => ${options.ttlHours})`,
            })
            .returning(COLUMNS)
            .executeTakeFirstOrThrow();
          await recordAudit(tx, actor, {
            tenantId: organizationId,
            action: "invitation.created",
            resourceType: "invitation",
            resourceId: row.id,
          });
          return { status: 201, body: toInvitation(row) };
        },
      );
      return {
        invitation: result.body,
        status: result.status,
        ...(!result.replayed && token !== undefined && { token }),
      };
    },
  );
}

export function listInvitations(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  page: { limit: number; cursor?: string | undefined },
): Promise<{ items: Invitation[]; nextCursor: string | null }> {
  const scope = {
    operation: "listInvitations",
    owner: organizationId,
    sort: "-id",
  };
  const before =
    page.cursor === undefined ? undefined : cursors.decode(scope, page.cursor);
  // Invitations reveal email addresses of people outside the organization.
  return authorizeRead(
    database,
    { userId, organizationId, permission: "members:manage" },
    async (tx) => {
      let query = tx
        .selectFrom("invitations")
        .select(COLUMNS)
        .where("tenant_id", "=", organizationId)
        .orderBy("id", "desc")
        .limit(page.limit + 1);
      if (before !== undefined) query = query.where("id", "<", before);
      return toPage(
        (await query.execute()).map(toInvitation),
        page.limit,
        (id) => cursors.encode(scope, id),
      );
    },
  );
}

/** Revokes a pending invitation. Revoking one that is no longer pending changes nothing. */
export function revokeInvitation(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  invitationId: string,
): Promise<Invitation> {
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "members:manage",
      lockOrganization: true,
    },
    async (tx) => {
      const row = await tx
        .selectFrom("invitations")
        .select(COLUMNS)
        .where("tenant_id", "=", organizationId)
        .where("id", "=", invitationId)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new AppError("NOT_FOUND");
      if (row.status === "accepted") throw new AppError("INVITATION_ACCEPTED");
      if (row.status !== "pending") return toInvitation(row);

      const revoked = await tx
        .updateTable("invitations")
        .set({ status: "revoked", updated_at: new Date() })
        .where("tenant_id", "=", organizationId)
        .where("id", "=", invitationId)
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "invitation.revoked",
        resourceType: "invitation",
        resourceId: invitationId,
        changedFields: ["status"],
      });
      return toInvitation(revoked);
    },
  );
}

/** Explains a refusal in the log. Callers always see the same INVITATION_INVALID. */
class InvitationRefused extends Error {
  readonly code: string;
  constructor(reason: string) {
    super(reason);
    this.code = `INVITATION_${reason}`;
  }
}

const refuse = (reason: string) =>
  new AppError("INVITATION_INVALID", { cause: new InvitationRefused(reason) });

/**
 * Accepts an invitation for the signed-in user, whose verified email must match. Repeating a
 * successful acceptance returns the same organization.
 */
export function acceptInvitation(
  database: TenantDatabase,
  actor: Actor & { readonly verifiedEmail: string | null },
  token: string,
): Promise<Organization> {
  return database.withInvitation(
    { userId: actor.userId, tokenHash: hashToken(token) },
    async (tx, enterOrganization) => {
      const found = await tx
        .selectFrom("invitations")
        .select(["id", "tenant_id"])
        .executeTakeFirst();
      if (!found) throw refuse("UNKNOWN");
      const organizationId = found.tenant_id;
      await enterOrganization(organizationId);

      // The lock order of ADR-0004: organization, then the invitation.
      await tx
        .selectFrom("organizations")
        .select("id")
        .where("id", "=", organizationId)
        .forNoKeyUpdate()
        .execute();
      const invitation = await tx
        .selectFrom("invitations")
        .select([...COLUMNS, "accepted_by"])
        .where("tenant_id", "=", organizationId)
        .where("id", "=", found.id)
        .forUpdate()
        .executeTakeFirstOrThrow();

      if (
        invitation.status === "accepted" &&
        invitation.accepted_by === actor.userId
      )
        return organizationFor(tx, organizationId, actor.userId);
      if (invitation.status !== "pending")
        throw refuse(invitation.status.toUpperCase());
      if (invitation.expired) throw refuse("EXPIRED");
      if (actor.verifiedEmail?.toLowerCase() !== invitation.email)
        throw refuse("EMAIL_MISMATCH");

      const existing = await tx
        .selectFrom("memberships")
        .select("id")
        .where("tenant_id", "=", organizationId)
        .where("user_id", "=", actor.userId)
        .executeTakeFirst();
      // An invitation never changes an existing membership, including a disabled one.
      if (existing) throw new AppError("ALREADY_MEMBER");

      const membership = await tx
        .insertInto("memberships")
        .values({
          tenant_id: organizationId,
          user_id: actor.userId,
          role: invitation.role,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tx
        .updateTable("invitations")
        .set({
          status: "accepted",
          accepted_by: actor.userId,
          updated_at: new Date(),
        })
        .where("tenant_id", "=", organizationId)
        .where("id", "=", invitation.id)
        .execute();
      await recordAudit(tx, actor, {
        tenantId: organizationId,
        action: "invitation.accepted",
        resourceType: "member",
        resourceId: membership.id,
      });
      return organizationFor(tx, organizationId, actor.userId);
    },
  );
}

async function organizationFor(
  tx: Tx,
  organizationId: string,
  userId: string,
): Promise<Organization> {
  const row = await tx
    .selectFrom("organizations")
    .innerJoin("memberships", "memberships.tenant_id", "organizations.id")
    .select([
      "organizations.id",
      "organizations.name",
      "organizations.slug",
      "organizations.status",
      "organizations.created_at",
      "organizations.updated_at",
      "memberships.role",
    ])
    .where("organizations.id", "=", organizationId)
    .where("memberships.user_id", "=", userId)
    .executeTakeFirstOrThrow();
  return toOrganization(row, row.role);
}
