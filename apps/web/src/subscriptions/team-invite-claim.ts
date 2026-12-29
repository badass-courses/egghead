import { randomUUID } from "node:crypto";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { eq } from "drizzle-orm";
import { runtimeSuppressionCheck } from "../access/erasure-suppression";
import { users } from "../db/schema";
import { copyAtSignup } from "../marketing/copy";
import type { SignupRoute } from "../signup/signup-route";
import { mysqlSignupRouteReaders, resolvePaidSignupRoute } from "../signup/signup-route";
import { getMembershipSqlClient } from "./database";
import { ensurePersonalOrganizationIn } from "./personal-organization";
import { getSubscriptionStore, type Transaction } from "./store";
import type { BoundTeamInvite } from "./team-invite-link";

export type InviteClaimResult =
  | { readonly status: "assigned" | "already-assigned"; readonly userId: string }
  | { readonly status: "full" | "paused" | "not-found" | "refused" };

export type InviteClaimDeps = {
  /** The identity route for the invited address, read fresh at the click. */
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  readonly claim: (input: {
    subscriptionId: string;
    resolveUser: (transaction: Transaction) => Promise<string | null>;
  }) => Promise<InviteClaimResult>;
  readonly isSuppressed: (transaction: Transaction, emailNormalized: string) => Promise<boolean>;
  readonly newUserId: () => string;
  readonly now: () => Date;
};

/** CourseBuilder's ban marks, as the access bridge reads them
 * (access-bridge-new-paid-store.ts): the role, or `fields.isBanned`. */
function bannedUser(row: { role: string | null; fields: unknown }) {
  if (row.role === "banned") return true;
  if (typeof row.fields !== "object" || row.fields === null) return false;
  const flag: unknown = Reflect.get(row.fields, "isBanned");
  return flag === true || flag === "true" || flag === 1 || flag === "1";
}

/**
 * The invitee's click (team seats slice 4): seat the invited address, creating
 * its CB user when it has none, all under the subscription row lock. A Rails
 * route (a tombstone, a live Rails subscription, an ambiguous or taken Rails
 * id) seats nobody. An account found under the lock is used, never a second
 * one, and only when its stored address is exactly the invite's: one the
 * email column merely folds onto it (case, accents) is refused, because
 * login-only sign-in refuses a non-canonical stored address and the seat
 * would be taken by an account that cannot sign in.
 * A banned account is never seated. Suppression and the erasure sentinel
 * are checked again inside the transaction, after the identity is bound. A refusal or a full team rolls
 * back the user and organization with the seat.
 */
export async function claimTeamInviteSeat(
  invite: BoundTeamInvite,
  deps: InviteClaimDeps,
): Promise<InviteClaimResult> {
  const route = await deps.route(invite.email);
  if (route.kind === "rails") return { status: "refused" };
  const now = deps.now();
  return deps.claim({
    subscriptionId: invite.subscriptionId,
    resolveUser: async (transaction) => {
      const [existing] = await transaction
        .select({ id: users.id, email: users.email, role: users.role, fields: users.fields })
        .from(users)
        .where(eq(users.email, invite.email))
        .limit(1)
        .for("update");
      if (existing && (existing.email !== invite.email || bannedUser(existing))) return null;
      let userId: string;
      if (existing) userId = existing.id;
      // The account the route saw is gone: seat nobody rather than recreate it.
      else if (route.kind === "existing_cb_account") return null;
      else {
        userId = deps.newUserId();
        await transaction.insert(users).values({
          id: userId,
          email: invite.email,
          fields: route.kind === "cb_link" ? { legacyRailsUserId: route.railsUserId } : {},
          createdAt: now,
        });
        await ensurePersonalOrganizationIn(transaction, { id: userId, email: invite.email });
      }
      if (
        isErasureSentinelUser({ id: userId, email: invite.email }) ||
        (await deps.isSuppressed(transaction, invite.email))
      )
        return null;
      if (!existing) await copyAtSignup(transaction, userId, invite.email);
      return userId;
    },
  });
}

/** Production: the membership writer for every read and write. */
export function runtimeInviteClaimDeps(): InviteClaimDeps {
  const sql = getMembershipSqlClient();
  return {
    route: (emailNormalized) =>
      resolvePaidSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(sql)),
    claim: (input) => getSubscriptionStore().claimInvitedSeat(input),
    isSuppressed: (transaction, email) => runtimeSuppressionCheck("access", transaction)(email),
    newUserId: () => randomUUID(),
    now: () => new Date(),
  };
}
