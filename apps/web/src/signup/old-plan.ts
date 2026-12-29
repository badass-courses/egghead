import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { isOver } from "@egghead/core/own-plan";
import { eq } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { users } from "../db/schema";
import { FixedMessageError, reportUnreadable } from "../subscriptions/alerts";
import { getMembershipServices } from "../subscriptions/catalog";
import { paysOnOldSite } from "../subscriptions/imported-billing";
import { customersReached, EndedPlanUnreadError, isEggheadPlan } from "../subscriptions/pilot";
import { hasImportedSubscriptionAccess } from "../subscriptions/status";
import type { RailsUserId } from "./legacy-identity-index";

type StripeClient = StripePaymentAdapter["stripe"];

/** As many customers as every other billing check reads for one address. */
const MOST_CUSTOMERS = 10;

/**
 * Whether Stripe has an egghead plan under this address that isn't over and wasn't
 * sold here. A plan that can't be told apart from one counts, and so does an address
 * with more customers or plans than we read. Plans sold here don't: every sale has
 * its own check for those, and the plan a buyer has just paid for must not be held
 * against them.
 */
export async function oldPlanAtStripe(stripe: StripeClient, email: string): Promise<boolean> {
  const customers = await customersReached(stripe, email);
  if (!customers || customers.size > MOST_CUSTOMERS) return true;
  const pages = await Promise.all(
    Array.from(customers, (customer) =>
      stripe.subscriptions.list({ customer, status: "all", limit: 100 }),
    ),
  );
  return pages.some(
    (page) =>
      page.has_more ||
      page.data.some((plan) => {
        if (plan.metadata["egghead_owner"] === "cb") return false;
        // Without all of its items, nobody can say whose plan it is.
        if (plan.items.has_more || plan.items.data.length === 0) return true;
        // An incomplete, expired attempt never became a plan.
        return plan.status !== "incomplete_expired" && isEggheadPlan(plan) && !isOver(plan);
      }),
  );
}

/**
 * What the legacy index's "still paying on Rails" mark comes down to once the index is
 * sealed: the mark never changes again, so it is only a reason to ask. Yes when the
 * account with this Rails id still has access from the import (a teammate has no
 * customer at Stripe), when that account pays for an old plan (Stripe may have it
 * under another address), or when Stripe has one under this address.
 *
 * Any read that fails throws EndedPlanUnreadError. That is never a no, and never a
 * refusal for good: a buyer is asked to try again, and a payment is delivered again.
 */
export async function hasRunningOldPlan(input: {
  readonly emailNormalized: string;
  readonly railsUserId: RailsUserId;
}): Promise<boolean> {
  try {
    const [account] = await getEggheadDatabase()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.legacyRailsUserId, input.railsUserId))
      .limit(1);
    if (
      account &&
      ((await hasImportedSubscriptionAccess(account.id)) || (await paysOnOldSite(account.id)))
    )
      return true;
    const services = getMembershipServices();
    if (!services) throw new FixedMessageError("Membership payments are unavailable");
    return await oldPlanAtStripe(services.payments.stripe, input.emailNormalized);
  } catch (error) {
    reportUnreadable("old-plan-unreadable", error);
    throw new EndedPlanUnreadError("plans", error);
  }
}
