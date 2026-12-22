import type { Tx } from "./database.ts";

/** Who made a change, and in which request. */
export interface Actor {
  readonly userId: string;
  readonly requestId: string;
}

/**
 * Records a change in the same transaction, so neither exists without the other. Record IDs and the
 * names of changed fields only, never their values, which can be personal or secret.
 */
export async function recordAudit(
  tx: Tx,
  actor: Actor,
  event: {
    readonly tenantId: string;
    readonly action: `${string}.${string}`;
    readonly resourceType: string;
    readonly resourceId: string;
    readonly changedFields?: readonly string[];
    /** IDs of other records the change concerns, such as a credential's environment. */
    readonly references?: Readonly<Record<string, string | null>>;
  },
): Promise<void> {
  await tx
    .insertInto("audit_events")
    .values({
      tenant_id: event.tenantId,
      actor_type: "user",
      actor_id: actor.userId,
      action: event.action,
      resource_type: event.resourceType,
      resource_id: event.resourceId,
      request_id: actor.requestId,
      metadata: JSON.stringify({
        ...(event.changedFields && { changedFields: event.changedFields }),
        ...(event.references && { references: event.references }),
      }),
    })
    .execute();
}
