import { type Actor, recordAudit } from "../../audit.ts";
import { authorizeRead, authorizeWrite } from "../../auth/authorization.ts";
import { hasPermission } from "../../auth/permissions.ts";
import type { TenantDatabase, Tx } from "../../database.ts";
import type { Role } from "../../database-schema.ts";
import { AppError } from "../../errors.ts";
import { type CursorSigner, toPage } from "../../pagination.ts";

export interface Member {
  /** The membership ID, used in member URLs. */
  readonly id: string;
  readonly userId: string;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly role: Role;
  readonly status: "active" | "disabled";
  readonly joinedAt: string;
}

interface MemberRow {
  id: string;
  user_id: string;
  email: string | null;
  display_name: string | null;
  role: Role;
  status: "active" | "disabled";
  created_at: Date;
}

const toMember = (row: MemberRow): Member => ({
  id: row.id,
  userId: row.user_id,
  email: row.email,
  displayName: row.display_name,
  role: row.role,
  status: row.status,
  joinedAt: row.created_at.toISOString(),
});

function selectMembers(tx: Tx, organizationId: string) {
  return tx
    .selectFrom("memberships")
    .innerJoin("users", "users.id", "memberships.user_id")
    .select([
      "memberships.id",
      "memberships.user_id",
      "users.email",
      "users.display_name",
      "memberships.role",
      "memberships.status",
      "memberships.created_at",
    ])
    .where("memberships.tenant_id", "=", organizationId);
}

/** Lists members in the order they joined. */
export function listMembers(
  database: TenantDatabase,
  cursors: CursorSigner,
  userId: string,
  organizationId: string,
  page: { limit: number; cursor?: string | undefined; role?: Role | undefined },
): Promise<{ items: Member[]; nextCursor: string | null }> {
  const scope = {
    operation: "listMembers",
    owner: organizationId,
    sort: "id",
    filters: { role: page.role },
  };
  const after =
    page.cursor === undefined ? undefined : cursors.decode(scope, page.cursor);
  return authorizeRead(
    database,
    { userId, organizationId, permission: "members:read" },
    async (tx) => {
      let query = selectMembers(tx, organizationId)
        .orderBy("memberships.id")
        .limit(page.limit + 1);
      if (page.role) query = query.where("memberships.role", "=", page.role);
      if (after !== undefined)
        query = query.where("memberships.id", ">", after);
      return toPage((await query.execute()).map(toMember), page.limit, (id) =>
        cursors.encode(scope, id),
      );
    },
  );
}

/**
 * Changes a member's role or status (ADR-0004, section 5). Only owners may make or change owners, and
 * an organization always keeps at least one active owner. A member who can no longer manage members
 * loses the invitations they sent.
 */
export function updateMember(
  database: TenantDatabase,
  actor: Actor,
  organizationId: string,
  memberId: string,
  change: {
    role?: Role | undefined;
    status?: "active" | "disabled" | undefined;
  },
): Promise<Member> {
  return authorizeWrite(
    database,
    {
      userId: actor.userId,
      organizationId,
      permission: "members:manage",
      // Serializes all member changes, which the owner count below relies on.
      lockOrganization: true,
    },
    async (tx, caller) => {
      const target = await tx
        .selectFrom("memberships")
        .select(["id", "user_id", "role", "status"])
        .where("tenant_id", "=", organizationId)
        .where("id", "=", memberId)
        .forUpdate()
        .executeTakeFirst();
      if (!target) throw new AppError("NOT_FOUND");

      const role = change.role ?? target.role;
      const status = change.status ?? target.status;
      const touchesOwner = target.role === "owner" || role === "owner";
      if (touchesOwner && !hasPermission(caller.role, "owners:manage"))
        throw new AppError("FORBIDDEN");

      const changedFields = [
        ...(role !== target.role ? ["role"] : []),
        ...(status !== target.status ? ["status"] : []),
      ];
      if (changedFields.length > 0) {
        const wasActiveOwner =
          target.role === "owner" && target.status === "active";
        if (wasActiveOwner && (role !== "owner" || status !== "active")) {
          const { owners } = await tx
            .selectFrom("memberships")
            .select((eb) => eb.fn.countAll<number>().as("owners"))
            .where("tenant_id", "=", organizationId)
            .where("role", "=", "owner")
            .where("status", "=", "active")
            .executeTakeFirstOrThrow();
          if (Number(owners) <= 1) throw new AppError("LAST_OWNER");
        }

        await tx
          .updateTable("memberships")
          .set({ role, status, updated_at: new Date() })
          .where("tenant_id", "=", organizationId)
          .where("id", "=", memberId)
          .execute();
        await recordAudit(tx, actor, {
          tenantId: organizationId,
          action: "member.updated",
          resourceType: "member",
          resourceId: memberId,
          changedFields,
        });

        const couldInvite =
          target.status === "active" &&
          hasPermission(target.role, "members:manage");
        const canInvite =
          status === "active" && hasPermission(role, "members:manage");
        if (couldInvite && !canInvite)
          await revokeInvitationsBy(tx, actor, organizationId, target.user_id);
      }

      return toMember(
        await selectMembers(tx, organizationId)
          .where("memberships.id", "=", memberId)
          .executeTakeFirstOrThrow(),
      );
    },
  );
}

async function revokeInvitationsBy(
  tx: Tx,
  actor: Actor,
  organizationId: string,
  inviterId: string,
): Promise<void> {
  const revoked = await tx
    .updateTable("invitations")
    .set({ status: "revoked", updated_at: new Date() })
    .where("tenant_id", "=", organizationId)
    .where("invited_by", "=", inviterId)
    .where("status", "=", "pending")
    .returning("id")
    .execute();
  for (const { id } of revoked) {
    await recordAudit(tx, actor, {
      tenantId: organizationId,
      action: "invitation.revoked",
      resourceType: "invitation",
      resourceId: id,
      changedFields: ["status"],
    });
  }
}
