import type { SignupRoute } from "../signup/signup-route";
import { mysqlSignupRouteReaders, resolvePaidSignupRoute } from "../signup/signup-route";
import { accountAtAddress, runtimeAccountDeps, type AccountDeps } from "./account-at-address";
import { getMembershipSqlClient } from "./database";
import { getSubscriptionStore, type Transaction } from "./store";
import type { BoundTeamInvite } from "./team-invite-link";

export type InviteClaimResult =
  | { readonly status: "assigned" | "already-assigned"; readonly userId: string }
  | { readonly status: "full" | "paused" | "not-found" | "refused" };

export type InviteClaimDeps = AccountDeps & {
  /** The identity route for the invited address, read fresh at the click. */
  readonly route: (emailNormalized: string) => Promise<SignupRoute>;
  readonly claim: (input: {
    subscriptionId: string;
    inviteKey: string | null;
    resolveUser: (transaction: Transaction) => Promise<string | null>;
  }) => Promise<InviteClaimResult>;
};

/**
 * The invitee's click (team seats slice 4): seat the invited address, creating
 * its CB user when it has none, all under the subscription row lock. A Rails
 * route (a tombstone, a live Rails subscription, an ambiguous or taken Rails
 * id) seats nobody. Whose account it is, and who gets none, is decided in
 * account-at-address.ts. A refusal or a full team rolls back the user and
 * organization with the seat.
 */
export async function claimTeamInviteSeat(
  invite: BoundTeamInvite,
  deps: InviteClaimDeps,
): Promise<InviteClaimResult> {
  const route = await deps.route(invite.email);
  if (route.kind === "rails") return { status: "refused" };
  return deps.claim({
    subscriptionId: invite.subscriptionId,
    inviteKey: invite.key,
    resolveUser: (transaction) =>
      accountAtAddress(transaction, { email: invite.email, route }, deps),
  });
}

/** Production: the membership writer for every read and write. */
export function runtimeInviteClaimDeps(): InviteClaimDeps {
  const sql = getMembershipSqlClient();
  return {
    route: (emailNormalized) =>
      resolvePaidSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(sql)),
    claim: (input) => getSubscriptionStore().claimInvitedSeat(input),
    ...runtimeAccountDeps,
  };
}
