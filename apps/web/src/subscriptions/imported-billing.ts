import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { getMembershipStripeProvider } from "../coursebuilder/stripe-provider";
import { knownErrorCode } from "../db/known-error-code";
import { getEggheadMysqlPool } from "../db/local-docker";
import { stripeSubscriptionGrantsAccess } from "./access";
import { builderPortal } from "./builder-payments";
import {
  importedPortal,
  othersOnAccount,
  paysForImportedPlan,
  type StripePlan,
} from "./imported-portal";
import type { PortalFlow } from "./pilot";
import { FixedMessageError } from "./alerts";
import { productionWriterRequested } from "./production";

type Subscription = Awaited<ReturnType<StripePaymentAdapter["getSubscription"]>>;

/** "No such plan" throws too. Stripe says that about every plan when the key is for
 * another account, and then every paying member would seem to have none.
 */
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

const MOST_PLANS = 1000;

/** Every plan on the customer, ended ones too. A list that hits the limit may leave
 * out another member's plan, so it is a failed read.
 */
async function readCustomerPlans(payments: StripePaymentAdapter, customer: string) {
  const plans = await payments.stripe.subscriptions
    .list({ customer, status: "all", limit: 100 })
    .autoPagingToArray({ limit: MOST_PLANS });
  if (plans.length >= MOST_PLANS)
    throw new FixedMessageError("Stripe customer has too many plans to read");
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

/** Whether canceling would end other people's access too. Unread counts as yes, so
 * nobody ends it for a team without being told.
 */
export async function sharesPlan(userId: string, plans: readonly Subscription[]) {
  try {
    return await othersOnAccount(
      getEggheadMysqlPool(),
      userId,
      plans.map((plan) => plan.id),
    );
  } catch (error) {
    console.error("[billing] People on an old-site plan were not read", knownErrorCode(error));
    return true;
  }
}

/** Plans whose payment failed, with no cancel scheduled: our cancel flow is for these. */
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
  const [failed] = cancelable(membership.plans);
  const ending = flow === "cancel" && failed !== undefined;
  const [first, ...others] = membership.plans;
  // Builder picks the page from the plan it is given, and the page is for the whole
  // customer. So it gets the one that needs paying.
  const plan = failed ?? first;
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
