import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { guestCustomerIntent, isGuestOrder, type PlanOwner } from "@egghead/core/own-plan";
import { isErasureSentinelUser } from "@egghead/core/erasure-sentinel";
import { NATIVE_SIGNUP_MARK } from "@egghead/core/membership-offer";
import { z } from "zod";
import { activeUser } from "./adopted-portal";
import { builderPortal } from "./builder-payments";
import { readEndedPlan, type PortalFlow } from "./pilot";
import type { RenewalSql } from "./renewal/journal";
import { renewalRecipient } from "./renewal/recipient";

export type GuestPortalInput = {
  userId: string;
  customerId: string;
  subscriptionId: string;
  /** The plan's own Stripe metadata, which carries the signup intent stamp. */
  planMetadata: Record<string, string>;
  flow?: PortalFlow;
};

/** A plan a signed-out checkout made: stamped with the signup intent, never a
 * user. Only chooses the path; the builder checks the Stripe facts. */
export function isGuestPlan(metadata: Record<string, string> | null | undefined) {
  return metadata?.["signup"] === NATIVE_SIGNUP_MARK && !metadata["userId"];
}

/** Our own rows name this user as the plan's one native owner on this customer, and
 * the user is active and not erased. */
export async function ownsNativePlan(
  input: Pick<GuestPortalInput, "userId" | "customerId" | "subscriptionId">,
  db: RenewalSql,
) {
  const owner = await renewalRecipient(db, input.subscriptionId, input.customerId);
  return (
    owner?.userId === input.userId &&
    !isErasureSentinelUser({ id: owner.userId, email: owner.email }) &&
    (await activeUser(db, input.userId))
  );
}

/**
 * How to recognise this buyer's own ended plans on their saved customer. A customer
 * from a signed-out purchase names only that purchase's intent. The intent counts
 * once our own rows say this user owns an ended plan it made there. Without that
 * proof the plan is somebody else's as far as checkout can tell. A failed read is no
 * answer at all (EndedPlanUnreadError).
 */
export async function buyerPlanOwner(
  stripe: StripePaymentAdapter["stripe"],
  /** Asked for only on a signed-out purchase's customer. */
  db: () => RenewalSql,
  userId: string,
  customerId: string | undefined,
): Promise<PlanOwner> {
  if (customerId === undefined) return { userId };
  return readEndedPlan("owner", () => planOwnerOn(stripe, db, userId, customerId));
}

async function planOwnerOn(
  stripe: StripePaymentAdapter["stripe"],
  db: () => RenewalSql,
  userId: string,
  customerId: string,
): Promise<PlanOwner> {
  const customer = await stripe.customers.retrieve(customerId);
  const signupIntentId = customer.deleted ? null : guestCustomerIntent(customer.metadata);
  if (signupIntentId === null) return { userId };
  const plans = await stripe.subscriptions.list({
    customer: customerId,
    status: "canceled",
    limit: 100,
  });
  // Any one of them will do: we may have no row for one, or an older plan.
  const owned = await Promise.all(
    plans.data
      .filter((plan) => isGuestOrder(plan.metadata, signupIntentId))
      .map((plan) => ownsNativePlan({ userId, customerId, subscriptionId: plan.id }, db())),
  );
  return owned.includes(true) ? { userId, signupIntentId } : { userId };
}

/**
 * The portal for someone who bought while signed out. Their Stripe customer and
 * plan carry the signup intent, not a user id, and nothing re-tags them, so the
 * regular portal refuses them. Web proves the owner from its own records: the
 * renewal resolver names this user as the plan's one native owner: our
 * subscription row's owner, our merchant customer row's user and that row's
 * Stripe customer id all agree. The user must be active and not erased.
 *
 * The signup intent row is not part of the proof: native-signup-retention
 * deletes fulfilled rows a week after they expire, so a lookup would lock a
 * guest out of billing for good. The intent id comes from the plan's own
 * stamp, and the builder proves the customer and every plan on it carry that
 * one intent. The plan is already bound to this user by our own rows, so its
 * stamp can't bring in someone else's customer.
 */
export async function guestOwnerPortal(
  input: GuestPortalInput,
  db: RenewalSql,
  open: typeof builderPortal = builderPortal,
): Promise<string | null> {
  if (!(await ownsNativePlan(input, db))) return null;
  const stamp = z.uuidv4().safeParse(input.planMetadata["signup_intent_id"]);
  if (!stamp.success) return null;
  return open({
    action: "guest-portal",
    userId: input.userId,
    customerId: input.customerId,
    subscriptionId: input.subscriptionId,
    signupIntentId: stamp.data,
    ...(input.flow ? { flow: input.flow } : {}),
  });
}
