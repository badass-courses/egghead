import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { isOver } from "@egghead/core/own-plan";
import { eq } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { users } from "../db/schema";
import {
  FixedMessageError,
  reportSubscriptionAlert,
  reportUnreadable,
  safeErrorSummary,
} from "../subscriptions/alerts";
import { getMembershipServices } from "../subscriptions/catalog";
import { paysOnOldSite } from "../subscriptions/imported-billing";
import {
  customersReached,
  EndedPlanUnreadError,
  isEggheadPlan,
  missingAtStripe,
} from "../subscriptions/pilot";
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
        // An incomplete, expired attempt never became a plan.
        if (plan.status === "incomplete_expired" || isOver(plan)) return false;
        // Without all of its items, nobody can say whose plan it is.
        if (plan.items.has_more || plan.items.data.length === 0) return true;
        return isEggheadPlan(plan);
      }),
  );
}

/** This account's plan from the old site. `missing`: our rows name a plan or a customer
 * that Stripe says it doesn't have. Asking again won't find it, so this isn't "try
 * again": nothing is sold, and a person has to look. Any other failed read throws. */
export async function importedPlan(userId: string): Promise<"none" | "running" | "missing"> {
  try {
    return (await paysOnOldSite(userId)) ? "running" : "none";
  } catch (error) {
    if (!missingAtStripe(error)) throw error;
    reportSubscriptionAlert("old-plan-missing");
    return "missing";
  }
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
      ((await hasImportedSubscriptionAccess(account.id)) ||
        (await importedPlan(account.id)) !== "none")
    )
      return true;
    const services = getMembershipServices();
    if (!services) throw new FixedMessageError("Membership payments are unavailable");
    return await oldPlanAtStripe(services.payments.stripe, input.emailNormalized);
  } catch (error) {
    reportUnreadable("old-plan-unreadable", error);
    // A driver error can quote the Rails id it was given, and whoever logs this error
    // may log its cause.
    throw new EndedPlanUnreadError("plans", safeErrorSummary(error));
  }
}
