import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { z } from "zod";
import { getMembershipStripeProvider } from "../coursebuilder/stripe-provider";
import { getEggheadMysqlPool } from "../db/local-docker";
import { stripeSubscriptionGrantsAccess } from "./access";
import { builderPortal } from "./builder-payments";
import { importedPortal, paysForImportedPlan, type StripePlan } from "./imported-portal";
import type { PortalFlow } from "./pilot";
import { FixedMessageError } from "./alerts";
import { productionWriterRequested } from "./production";

type Subscription = Awaited<ReturnType<StripePaymentAdapter["getSubscription"]>>;

const noSuchPlan = z.object({ code: z.literal("resource_missing"), statusCode: z.literal(404) });

/** The import names some plans Stripe never had: the old site gave gifts and invoiced
 * customers an id of its own. "No such plan" is an answer, and only that one is.
 * Any other failure throws.
 */
async function readPlan(payments: StripePaymentAdapter, subscriptionId: string) {
  try {
    return await payments.getSubscription(subscriptionId);
  } catch (error) {
    if (noSuchPlan.safeParse(error).success) return null;
    throw error;
  }
}

async function readRunningPlan(
  payments: StripePaymentAdapter,
  subscriptionId: string,
): Promise<StripePlan<Subscription> | null> {
  const plan = await readPlan(payments, subscriptionId);
  if (!plan || !stripeSubscriptionGrantsAccess(plan.status)) return null;
  const customerId = typeof plan.customer === "string" ? plan.customer : plan.customer.id;
  const customer = await payments.stripe.customers.retrieve(customerId);
  return { id: subscriptionId, customerId, customer, plan };
}

async function readCustomerPlans(payments: StripePaymentAdapter, customer: string) {
  const plans = await payments.stripe.subscriptions
    .list({ customer, status: "all", limit: 100 })
    .autoPagingToArray({ limit: 1000 });
  return plans.map((plan) => ({ id: plan.id, userId: plan.metadata["userId"] ?? null }));
}

/** Asked for only once the database names a plan. */
function stripePayments() {
  const payments = getMembershipStripeProvider()?.options.paymentsAdapter;
  if (payments instanceof StripePaymentAdapter) return payments;
  throw new FixedMessageError("Membership Stripe provider is unavailable");
}

export type ImportedMembership =
  /** No running plan from the old site. */
  | { state: "none" }
  /** There is one, and only Support can handle it. */
  | { state: "refused" }
  | {
      state: "open";
      payments: StripePaymentAdapter;
      customerId: string;
      plans: Subscription[];
    };

/** This member's running plans from the old site. A failed read throws; it is
 * never "none". `known` is a plan the caller already has: a team moved over from
 * the old site keeps its import record. Only the production writer can ask builder
 * for the page, so nothing is looked up without it.
 */
export async function getImportedMembership(
  userId: string,
  known?: string,
): Promise<ImportedMembership> {
  if (!productionWriterRequested()) return { state: "none" };
  const portal = await importedPortal(
    getEggheadMysqlPool(),
    {
      runningPlan: async (subscriptionId) =>
        subscriptionId === known ? null : readRunningPlan(stripePayments(), subscriptionId),
      customerPlans: (customerId) => readCustomerPlans(stripePayments(), customerId),
    },
    userId,
  );
  if (portal.state !== "open") return { state: portal.state };
  return {
    state: "open",
    payments: stripePayments(),
    customerId: portal.customerId,
    plans: portal.plans.map(({ plan }) => plan),
  };
}

/** For checkout: a second plan would bill them on both sites. A failed read throws. */
export async function paysOnOldSite(userId: string): Promise<boolean> {
  if (!productionWriterRequested()) return false;
  return paysForImportedPlan(
    getEggheadMysqlPool(),
    (subscriptionId) => readRunningPlan(stripePayments(), subscriptionId),
    userId,
  );
}

/** Past-due plans Stripe's own page won't cancel. */
export function cancelable(plans: readonly Subscription[]) {
  return plans.filter((plan) => plan.status === "past_due" && !plan.cancel_at_period_end);
}

/** The page for a lookup made at this click: what the profile showed is never
 * trusted. The payment may have gone through since Cancel was shown. Manage can then
 * cancel the plan, so the member goes there and no paid-up plan is ended at once.
 */
export async function importedPortalUrl(
  userId: string,
  membership: Extract<ImportedMembership, { state: "open" }>,
  flow?: PortalFlow,
) {
  const ending = flow === "cancel" && cancelable(membership.plans).length > 0;
  const [plan, ...others] = membership.plans;
  // Cancel ends one plan. Someone with another would think they had left, and the
  // other would still charge them.
  if (!plan || (ending && others.length > 0)) return null;
  return builderPortal({
    action: "rails-portal",
    userId,
    customerId: membership.customerId,
    subscriptionId: plan.id,
    ...(ending ? { flow } : {}),
  });
}
