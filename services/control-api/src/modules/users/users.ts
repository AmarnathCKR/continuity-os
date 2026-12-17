import type { Principal } from "../../auth/token-verifier.ts";
import type { TenantDatabase } from "../../database.ts";
import { AppError } from "../../errors.ts";

export interface CurrentUser {
  readonly id: string;
  readonly email: string | null;
  readonly displayName: string | null;
}

/**
 * Finds the user for a verified identity, creating them on their first request. Users are matched by
 * issuer and subject, never by email, which can be reassigned to someone else.
 */
export async function resolveUser(
  database: TenantDatabase,
  principal: Principal,
): Promise<CurrentUser> {
  const profile = {
    email: principal.verifiedEmail,
    display_name: principal.displayName,
  };
  const user = await database.withIdentity(principal, async (tx) => {
    const existing = await tx
      .selectFrom("users")
      .select(["id", "email", "display_name", "status"])
      .where("oidc_issuer", "=", principal.issuer)
      .where("oidc_subject", "=", principal.subject)
      .executeTakeFirst();
    if (
      existing &&
      existing.email === profile.email &&
      existing.display_name === profile.display_name
    )
      return existing;

    // Also handles a concurrent first request, which may have created the user since the read.
    return tx
      .insertInto("users")
      .values({
        oidc_issuer: principal.issuer,
        oidc_subject: principal.subject,
        ...profile,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["oidc_issuer", "oidc_subject"])
          .doUpdateSet({ ...profile, updated_at: new Date() }),
      )
      .returning(["id", "email", "display_name", "status"])
      .executeTakeFirstOrThrow();
  });
  if (user.status !== "active") throw new AppError("ACCOUNT_DISABLED");
  return { id: user.id, email: user.email, displayName: user.display_name };
}
