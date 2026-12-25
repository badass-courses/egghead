import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { getMembershipStripeProvider } from "../coursebuilder/stripe-provider";
import { getEggheadMysqlPool } from "../db/local-docker";
import { stripeSubscriptionGrantsAccess } from "./access";
import { builderPortal } from "./builder-payments";
import { importedPortal, type StripePlan } from "./imported-portal";
import type { PortalFlow } from "./pilot";
import { productionWriterRequested } from "./production";

type Subscription = Awaited<ReturnType<StripePaymentAdapter["getSubscription"]>>;

async function readRunningPlan(
  payments: StripePaymentAdapter,
  subscriptionId: string,
): Promise<StripePlan<Subscription> | null> {
  const plan = await payments.getSubscription(subscriptionId);
  if (!stripeSubscriptionGrantsAccess(plan.status)) return null;
  const customerId = typeof plan.customer === "string" ? plan.customer : plan.customer.id;
  const customer = await payments.stripe.customers.retrieve(customerId);
  return { id: subscriptionId, customerId, customer, plan };
}

/** This member's running plans from the old site, when billing may open for them.
 * Null means none, or a plan that Support has to handle. A failed read throws.
 * Only the production writer can ask builder for the page, so nothing is looked
 * up without it.
 */
export async function getImportedMembership(userId: string) {
  if (!productionWriterRequested()) return null;
  const payments = getMembershipStripeProvider()?.options.paymentsAdapter;
  if (!(payments instanceof StripePaymentAdapter)) return null;
  const portal = await importedPortal(
    getEggheadMysqlPool(),
    (subscriptionId) => readRunningPlan(payments, subscriptionId),
    userId,
  );
  if (portal.state !== "open") return null;
  return { payments, customerId: portal.customerId, plans: portal.plans.map(({ plan }) => plan) };
}

/** The plan Cancel would end at once. With more than one past due there is no
 * single plan to name, so there is no Cancel; Manage lists them all.
 */
export function planToCancel(plans: readonly Subscription[]) {
  const pastDue = plans.filter((plan) => plan.status === "past_due" && !plan.cancel_at_period_end);
  return pastDue.length === 1 ? (pastDue[0] ?? null) : null;
}

/** Repeats the whole lookup: what the page showed is never trusted. */
export async function importedPortalUrl(userId: string, flow?: PortalFlow) {
  const membership = await getImportedMembership(userId);
  if (!membership) return null;
  const plan = flow === "cancel" ? planToCancel(membership.plans) : membership.plans[0];
  if (!plan) return null;
  return builderPortal({
    action: "rails-portal",
    userId,
    customerId: membership.customerId,
    subscriptionId: plan.id,
    ...(flow ? { flow } : {}),
  });
}
