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

async function readCustomerPlanIds(payments: StripePaymentAdapter, customer: string) {
  const plans = await payments.stripe.subscriptions
    .list({ customer, status: "all", limit: 100 })
    .autoPagingToArray({ limit: 1000 });
  return plans.map((plan) => plan.id);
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
    {
      runningPlan: (subscriptionId) => readRunningPlan(payments, subscriptionId),
      customerPlanIds: (customerId) => readCustomerPlanIds(payments, customerId),
    },
    userId,
  );
  if (portal.state !== "open") return null;
  return { payments, customerId: portal.customerId, plans: portal.plans.map(({ plan }) => plan) };
}

/** Past-due plans Stripe's own page won't cancel. */
function cancelable(plans: readonly Subscription[]) {
  return plans.filter((plan) => plan.status === "past_due" && !plan.cancel_at_period_end);
}

/** The plan Cancel would end at once. With more than one past due there is no
 * single plan to name, so there is no Cancel; Manage lists them all.
 */
export function planToCancel(plans: readonly Subscription[]) {
  const [plan, ...others] = cancelable(plans);
  return plan && others.length === 0 ? plan : null;
}

/** Repeats the whole lookup: what the page showed is never trusted. The payment may
 * have gone through since Cancel was shown. Manage can then cancel the plan, so the
 * member goes there and no paid-up plan is ended at once.
 */
export async function importedPortalUrl(userId: string, flow?: PortalFlow) {
  const membership = await getImportedMembership(userId);
  if (!membership) return null;
  const ending = flow === "cancel" && cancelable(membership.plans).length > 0;
  const plan = ending ? planToCancel(membership.plans) : membership.plans[0];
  if (!plan) return null;
  return builderPortal({
    action: "rails-portal",
    userId,
    customerId: membership.customerId,
    subscriptionId: plan.id,
    ...(ending ? { flow } : {}),
  });
}
