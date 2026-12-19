import { and, eq, isNull } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { entitlements, organizationMemberships, subscription } from "../db/schema";
import {
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
  subscriptionGrantId,
} from "./access";
import { subscriptionStateSchema, subscriptionAvailableSeats } from "./lifecycle";
import { getOwnedTeamSubscription } from "./team";

/** Read the owner's actual /team view and match every live grant to an
 * assignment. A later invitation may already have taken another seat. */
export async function teamCheckoutReady(
  userId: string,
  subscriptionId: string,
  stripeSubscriptionId: string,
  readRoster = getOwnedTeamSubscription,
) {
  // A seat change can commit between any two reads. On disagreement, repeat
  // the entire check once so no roster, assignment or grant is reused.
  const check = async () =>
    matchesTeamCheckout(await readRoster(userId), userId, subscriptionId, stripeSubscriptionId);
  return (await check()) || check();
}

async function matchesTeamCheckout(
  roster: Awaited<ReturnType<typeof getOwnedTeamSubscription>>,
  userId: string,
  subscriptionId: string,
  stripeSubscriptionId: string,
) {
  if (
    !roster ||
    roster.id !== subscriptionId ||
    roster.stripeSubscriptionId !== stripeSubscriptionId ||
    roster.ownerId !== userId ||
    !roster.ownerHasSeat
  )
    return false;
  const db = getEggheadDatabase();
  const [row] = await db.select().from(subscription).where(eq(subscription.id, subscriptionId));
  const parsed = subscriptionStateSchema.safeParse(row?.fields?.["membershipState"]);
  if (!row?.organizationId || !row.fields?.["teamCheckout"] || !parsed.success) return false;
  const state = parsed.data;
  const now = Date.now();
  if (
    state.kind !== "team" ||
    state.ownerId !== userId ||
    state.status !== row.status ||
    !["active", "past_due"].includes(state.status) ||
    !state.currentPeriodEnd ||
    state.currentPeriodEnd * 1000 <= now ||
    roster.totalSeats !== state.seats ||
    roster.usedSeats !== state.assignments.length ||
    roster.availableSeats !== subscriptionAvailableSeats(state, now) ||
    roster.members.length !== roster.usedSeats
  )
    return false;
  const grants = await db
    .select({ grant: entitlements, member: organizationMemberships })
    .from(entitlements)
    .leftJoin(
      organizationMemberships,
      eq(organizationMemberships.id, entitlements.organizationMembershipId),
    )
    .where(
      and(
        eq(entitlements.sourceId, subscriptionId),
        eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
        isNull(entitlements.deletedAt),
      ),
    )
    .limit(101);
  const periodEnd = state.currentPeriodEnd * 1000;
  return (
    grants.length === roster.usedSeats &&
    state.assignments.every(
      ({ userId: assigned }) =>
        roster.members.some((member) => member.userId === assigned) &&
        grants.some(
          ({ grant, member }) =>
            grant.id === subscriptionGrantId(stripeSubscriptionId, assigned) &&
            grant.sourceId === row.id &&
            grant.userId === assigned &&
            member?.userId === assigned &&
            grant.entitlementType === EGGHEAD_SUBSCRIPTION_ENTITLEMENT &&
            grant.organizationId === row.organizationId &&
            member.organizationId === row.organizationId &&
            grant.expiresAt?.getTime() === periodEnd &&
            grant.metadata?.["stripeSubscriptionId"] === stripeSubscriptionId &&
            grant.metadata["status"] === state.status &&
            grant.metadata["productId"] === row.productId,
        ),
    )
  );
}
