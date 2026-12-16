import { and, desc, eq, gt, inArray, isNull, or, sql, type SQLWrapper } from "drizzle-orm";
import { evaluateAccessEntitlementRows, readAccessEntitlementsForUser } from "../access/evaluate";
import { getCourseBuilderAdapter, getEggheadDatabase } from "../db/adapter";
import { entitlements, merchantCustomer, merchantSubscription, subscription } from "../db/schema";
import {
  CURRENT_SUBSCRIPTION_STATUSES,
  EGGHEAD_SUBSCRIPTION_ENTITLEMENT,
  STRIPE_SUBSCRIPTION_SOURCE,
} from "./access";
import { isTeamSubscription, teamSubscriptionFieldsSchema } from "./team-contracts";
import { IMPORTED_GRANT_SOURCE } from "./grants/policy";

// The two subscription tables use utf8mb4_unicode_ci. Customer and grant
// IDs use utf8mb4_0900_ai_ci. Compare exact IDs without casting the indexed
// subscription lookup column. A plain equality can fail with MySQL 1267.
// The first equality uses the index. The second rejects case-only matches.
function subscriptionLink(indexed: SQLWrapper, reference: SQLWrapper) {
  return sql`(${indexed} = ${reference} COLLATE utf8mb4_unicode_ci AND ${indexed} = CAST(${reference} AS BINARY))`;
}

/** Use the lesson reader without a playlist. Lifetime and staff access also
 * cover the library, while a purchase of one course does not. */
export async function hasLibraryAccess(userId: string) {
  return evaluateAccessEntitlementRows(await readAccessEntitlementsForUser(userId), {}).granted;
}

/** Fulfillment can be replayed after the new seat exists. Never classify
 * the seat this very payment created as a second subscription. */
export async function hasImportedSubscriptionAccess(userId: string) {
  const rows = await readAccessEntitlementsForUser(userId);
  return rows.some(
    (row) =>
      row.entitlementType === EGGHEAD_SUBSCRIPTION_ENTITLEMENT &&
      row.sourceType === IMPORTED_GRANT_SOURCE,
  );
}

/** A paid checkout is ready only when this subscription has granted this buyer a seat. */
export function hasCheckoutSeat(
  userId: string,
  subscriptionId: string,
  stripeSubscriptionId: string,
) {
  return checkoutSeatExists(userId, stripeSubscriptionId, { subscriptionId });
}

/** A failed run may have committed access before receiving the local row id. */
export function hasCheckoutSeatForCustomer(
  userId: string,
  stripeCustomerId: string,
  stripeSubscriptionId: string,
) {
  return checkoutSeatExists(userId, stripeSubscriptionId, { stripeCustomerId });
}

async function checkoutSeatExists(
  userId: string,
  stripeSubscriptionId: string,
  identity: { subscriptionId: string } | { stripeCustomerId: string },
) {
  const [row] = await getEggheadDatabase()
    .select({ id: entitlements.id })
    .from(entitlements)
    .innerJoin(subscription, subscriptionLink(subscription.id, entitlements.sourceId))
    .innerJoin(
      merchantSubscription,
      eq(merchantSubscription.id, subscription.merchantSubscriptionId),
    )
    .innerJoin(
      merchantCustomer,
      subscriptionLink(merchantSubscription.merchantCustomerId, merchantCustomer.id),
    )
    .where(
      and(
        eq(merchantSubscription.identifier, stripeSubscriptionId),
        eq(entitlements.userId, userId),
        "subscriptionId" in identity
          ? eq(entitlements.sourceId, identity.subscriptionId)
          : and(
              eq(merchantCustomer.identifier, identity.stripeCustomerId),
              eq(merchantCustomer.userId, userId),
            ),
        eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
        eq(entitlements.entitlementType, EGGHEAD_SUBSCRIPTION_ENTITLEMENT),
        isNull(entitlements.deletedAt),
        or(isNull(entitlements.expiresAt), gt(entitlements.expiresAt, sql`CURRENT_TIMESTAMP(3)`)),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * The subscription whose billing this user manages. A current row (active,
 * past_due, trialing) wins over any newer non-current one, so an old canceled
 * attempt cannot hide a live subscription; otherwise the newest row is returned
 * so a lapsed owner can still open billing.
 */
export async function getBillingSubscriptionForUser(userId: string) {
  const [owned] = await getEggheadDatabase()
    .select({ subscription })
    .from(subscription)
    .innerJoin(
      merchantSubscription,
      eq(merchantSubscription.id, subscription.merchantSubscriptionId),
    )
    .innerJoin(
      merchantCustomer,
      subscriptionLink(merchantSubscription.merchantCustomerId, merchantCustomer.id),
    )
    .where(eq(merchantCustomer.userId, userId))
    .orderBy(
      sql`case when ${inArray(subscription.status, CURRENT_SUBSCRIPTION_STATUSES)} then 0 else 1 end`,
      desc(subscription.createdAt),
    )
    .limit(1);
  return owned?.subscription ?? null;
}

/**
 * A current team subscription this user owns, found through their organization
 * memberships. Membership alone never makes someone a beneficiary: a teammate in
 * a buyer's organization does not get the buyer's individual subscription, and a
 * member of a paused or suspended team has no grant and so no subscription.
 * Beneficiaries come from live grants (the seat-grant branch below).
 */
async function getOwnedTeamThroughMembership(userId: string) {
  const db = getEggheadDatabase();
  const memberships = await getCourseBuilderAdapter().getMembershipsForUser(userId);
  const organizationIds = memberships
    .map((membership) => membership.organizationId)
    .filter((organizationId): organizationId is string => Boolean(organizationId));
  if (organizationIds.length === 0) return null;

  const currentSubscriptions = await db.query.subscription.findMany({
    where: and(
      inArray(subscription.organizationId, organizationIds),
      inArray(subscription.status, CURRENT_SUBSCRIPTION_STATUSES),
    ),
    limit: 100,
  });
  return (
    currentSubscriptions.find((candidate) => {
      const fields = teamSubscriptionFieldsSchema.safeParse(candidate.fields);
      return (
        isTeamSubscription(candidate.fields) && fields.success && fields.data.ownerId === userId
      );
    }) ?? null
  );
}

/**
 * A current subscription this user benefits from: owned through the Stripe
 * customer, a current team the user owns in one of their organizations, or held
 * as a live seat grant. Organization membership alone grants nothing. A seat grant with a NULL `expiresAt` has no expiry and counts.
 *
 * Callers checked: `app/pricing/page.tsx` (current plan display),
 * `app/thanks/subscription/page.tsx` (post-checkout state) and
 * `subscriptions/checkout.ts` (refuses a second checkout as "existing").
 */
/** A signed-in checkout this user paid, stored as `incomplete` until it is
 * reconciled (storeMembershipCheckoutRows). The current-subscription read above
 * leaves it out, so native signup counts it separately (PR 172 H2).
 */
export async function hasUnreconciledCheckoutForUser(userId: string) {
  const [row] = await getEggheadDatabase()
    .select({ id: subscription.id })
    .from(subscription)
    .innerJoin(
      merchantSubscription,
      eq(merchantSubscription.id, subscription.merchantSubscriptionId),
    )
    .innerJoin(
      merchantCustomer,
      subscriptionLink(merchantSubscription.merchantCustomerId, merchantCustomer.id),
    )
    .where(and(eq(merchantCustomer.userId, userId), eq(subscription.status, "incomplete")))
    .limit(1);
  return Boolean(row);
}

export async function getCurrentSubscriptionForUser(userId: string) {
  const db = getEggheadDatabase();
  const [owned] = await db
    .select({ subscription })
    .from(subscription)
    .innerJoin(
      merchantSubscription,
      eq(merchantSubscription.id, subscription.merchantSubscriptionId),
    )
    .innerJoin(
      merchantCustomer,
      subscriptionLink(merchantSubscription.merchantCustomerId, merchantCustomer.id),
    )
    .where(
      and(
        eq(merchantCustomer.userId, userId),
        inArray(subscription.status, CURRENT_SUBSCRIPTION_STATUSES),
      ),
    )
    .orderBy(desc(subscription.createdAt))
    .limit(1);
  if (owned) return owned.subscription;
  const ownedTeam = await getOwnedTeamThroughMembership(userId);
  if (ownedTeam) return ownedTeam;
  const [assigned] = await db
    .select({ subscription })
    .from(entitlements)
    .innerJoin(subscription, subscriptionLink(subscription.id, entitlements.sourceId))
    .where(
      and(
        eq(entitlements.sourceType, STRIPE_SUBSCRIPTION_SOURCE),
        eq(entitlements.userId, userId),
        isNull(entitlements.deletedAt),
        // NULL expiry means no expiry, but only for subscription seat grants.
        or(
          gt(entitlements.expiresAt, new Date()),
          and(
            isNull(entitlements.expiresAt),
            eq(entitlements.entitlementType, EGGHEAD_SUBSCRIPTION_ENTITLEMENT),
          ),
        ),
        inArray(subscription.status, CURRENT_SUBSCRIPTION_STATUSES),
      ),
    )
    .orderBy(desc(subscription.createdAt))
    .limit(1);
  return assigned?.subscription ?? null;
}
