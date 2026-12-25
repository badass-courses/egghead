import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { and, eq } from "drizzle-orm";

import { getMembershipStripeProvider, getSiteUrl } from "../coursebuilder/stripe-provider";
import { getEggheadDatabase } from "../db/adapter";
import { getEggheadMysqlPool } from "../db/local-docker";
import { knownErrorCode } from "../db/known-error-code";
import { stripeSubscriptionGrantsAccess } from "./access";
import { adoptedOwnerPortal } from "./adopted-portal";
import { guestOwnerPortal, isGuestPlan } from "./guest-portal";
import { getImportedMembership, importedPortalUrl, planToCancel } from "./imported-billing";
import { merchantCustomer, merchantSubscription } from "../db/schema";
import { isReadOnlyBeta } from "../runtime";
import { getBillingSubscriptionForUser } from "./status";
import { membershipPortal, type PortalFlow } from "./pilot";
import { handoverState, isHandedBack, isTeamSubscription } from "./team-contracts";
import { productionWriterRequested } from "./production";
import { verifiedVolumePrice } from "./volume-price";
import { proSeatCents } from "./public-offer";
import { getStripeSubscriptionCurrentPeriodEnd } from "./stripe";

export type MembershipBillingSummary = {
  billingInterval: string;
  cost: string | null;
  renewsAt: Date;
  cancelAtPeriodEnd: boolean;
  /** Stripe still bills this plan; false for one that ended. */
  running: boolean;
  /** Stripe's portal shows no cancel button for a past_due plan; offer the cancel flow. */
  pastDue: boolean;
  /** This same plan is a team's: signed-in, guest or adopted from Rails. */
  team: boolean;
  invoicePdfUrl: string | null;
};

/** What the profile shows. The interval and date are null for several plans on
 * one customer: no single one is true for all of them. */
export type MemberBilling = Pick<
  MembershipBillingSummary,
  "cost" | "cancelAtPeriodEnd" | "running" | "pastDue" | "team"
> & { billingInterval: string | null; renewsAt: Date | null };

const STRIPE_TWO_DECIMAL_ZERO_DECIMAL_CURRENCIES: Record<string, true> = {
  ISK: true,
  UGX: true,
};
export function formatProductPrice(unitAmount: number, currency: string) {
  if (!Number.isFinite(unitAmount) || !currency) return null;

  try {
    const wholeAmount = Number.isInteger(unitAmount);

    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currency.toUpperCase(),
      ...(wholeAmount ? { minimumFractionDigits: 0, maximumFractionDigits: 0 } : {}),
    }).format(unitAmount);
  } catch {
    return null;
  }
}

export function formatMembershipCost(
  unitAmount: number | null,
  currency: string | null,
  quantity: number | null,
) {
  if (unitAmount === null || !Number.isFinite(unitAmount) || !currency) return null;

  try {
    const currencyCode = currency.toUpperCase();
    const formatter = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: currencyCode,
    });
    const fractionDigits =
      currencyCode in STRIPE_TWO_DECIMAL_ZERO_DECIMAL_CURRENCIES
        ? 2
        : (formatter.resolvedOptions().maximumFractionDigits ?? 2);
    const itemQuantity = quantity && quantity > 0 ? quantity : 1;

    return formatter.format((unitAmount * itemQuantity) / 10 ** fractionDigits);
  } catch {
    return null;
  }
}

export function stripeInvoiceDownloadUrl(invoicePdf: string | null | undefined) {
  if (!invoicePdf) return null;

  try {
    const url = new URL(invoicePdf);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function membershipIntervalLabel(interval: string | null, intervalCount: number | null) {
  const count = intervalCount && intervalCount > 0 ? intervalCount : 1;

  if (count === 1) {
    if (interval === "day") return "Daily";
    if (interval === "week") return "Weekly";
    if (interval === "month") return "Monthly";
    if (interval === "year") return "Yearly";
    return "Recurring";
  }

  const unit = interval ? `${interval}${count === 1 ? "" : "s"}` : "billing periods";
  return `Every ${count} ${unit}`;
}

async function getStripeMembershipForUser(userId: string) {
  const currentSubscription = await getBillingSubscriptionForUser(userId);
  if (!currentSubscription) return null;

  const db = getEggheadDatabase();
  const storedMerchantSubscription = await db.query.merchantSubscription.findFirst({
    where: eq(merchantSubscription.id, currentSubscription.merchantSubscriptionId),
  });
  const stripeProvider = getMembershipStripeProvider();
  const paymentsAdapter = stripeProvider?.options.paymentsAdapter;

  if (
    !storedMerchantSubscription?.identifier ||
    !(paymentsAdapter instanceof StripePaymentAdapter)
  ) {
    return null;
  }

  const ownedMerchantCustomer = await db.query.merchantCustomer.findFirst({
    where: and(
      eq(merchantCustomer.id, storedMerchantSubscription.merchantCustomerId),
      eq(merchantCustomer.userId, userId),
    ),
  });
  if (!ownedMerchantCustomer) return null;

  const stripeSubscription = await paymentsAdapter.getSubscription(
    storedMerchantSubscription.identifier,
  );

  const customer = stripeSubscription.customer;
  if (
    stripeSubscription.id !== storedMerchantSubscription.identifier ||
    (typeof customer === "string" ? customer : customer.id) !== ownedMerchantCustomer.identifier
  )
    return null;
  return { paymentsAdapter, stripeSubscription, fields: currentSubscription.fields };
}

async function getLatestInvoicePdfUrl(
  paymentsAdapter: StripePaymentAdapter,
  latestInvoice: Awaited<ReturnType<StripePaymentAdapter["getSubscription"]>>["latest_invoice"],
) {
  if (!latestInvoice) return null;

  try {
    const invoice =
      typeof latestInvoice === "string"
        ? await paymentsAdapter.stripe.invoices.retrieve(latestInvoice)
        : latestInvoice;

    return stripeInvoiceDownloadUrl(invoice.invoice_pdf);
  } catch {
    return null;
  }
}

export async function getMembershipBillingSummary(
  userId: string,
): Promise<MembershipBillingSummary | null> {
  try {
    const membership = await getStripeMembershipForUser(userId);
    // A team handed back to Rails is billed there: its buttons here would refuse.
    if (!membership || isHandedBack(membership.fields)) return null;

    const subscriptionItem = membership.stripeSubscription.items.data[0];
    const price = subscriptionItem?.price;
    const periodEnd = getStripeSubscriptionCurrentPeriodEnd(membership.stripeSubscription);
    if (!periodEnd || !Number.isFinite(periodEnd)) return null;
    const invoicePdfUrl = await getLatestInvoicePdfUrl(
      membership.paymentsAdapter,
      membership.stripeSubscription.latest_invoice,
    );

    let seatCents = price?.unit_amount ?? null;
    if (price?.billing_scheme === "tiered" && subscriptionItem?.quantity) {
      try {
        const expanded = await membership.paymentsAdapter.stripe.prices.retrieve(price.id, {
          expand: ["tiers"],
        });
        const { cadence, stripePrice } = verifiedVolumePrice(expanded);
        if (stripePrice.id === price.id && stripePrice.currency === price.currency)
          seatCents = proSeatCents(cadence, subscriptionItem.quantity);
      } catch {
        // Leave cost unknown without hiding the paid invoice or renewal date.
        seatCents = null;
      }
    }
    return {
      billingInterval: membershipIntervalLabel(
        price?.recurring?.interval ?? null,
        price?.recurring?.interval_count ?? null,
      ),
      cost: formatMembershipCost(
        seatCents,
        price?.currency ?? null,
        subscriptionItem?.quantity ?? null,
      ),
      renewsAt: new Date(periodEnd * 1000),
      cancelAtPeriodEnd: membership.stripeSubscription.cancel_at_period_end,
      running: stripeSubscriptionGrantsAccess(membership.stripeSubscription.status),
      pastDue: membership.stripeSubscription.status === "past_due",
      team: isTeamSubscription(membership.fields),
      invoicePdfUrl,
    };
  } catch {
    return null;
  }
}

/** Many old plans carry a discount for life, so the list price would be wrong. */
async function nextInvoiceCost(
  { payments }: NonNullable<Awaited<ReturnType<typeof getImportedMembership>>>,
  subscriptionId: string,
) {
  try {
    const next = await payments.stripe.invoices.retrieveUpcoming({ subscription: subscriptionId });
    return formatMembershipCost(next.amount_due, next.currency, 1);
  } catch {
    // Unknown, without hiding the renewal date.
    return null;
  }
}

function hasSeveralSeats(plan: { items: { data: { quantity?: number | null | undefined }[] } }) {
  return (plan.items.data[0]?.quantity ?? 1) > 1;
}

async function importedBilling(userId: string): Promise<MemberBilling | null> {
  const membership = await getImportedMembership(userId);
  if (!membership) return null;
  const [plan, ...others] = membership.plans;
  if (!plan) return null;
  if (others.length > 0) {
    const cancelable = planToCancel(membership.plans);
    return {
      billingInterval: null,
      cost: null,
      renewsAt: null,
      cancelAtPeriodEnd: false,
      running: true,
      pastDue: cancelable !== null,
      team: cancelable !== null && hasSeveralSeats(cancelable),
    };
  }
  const recurring = plan.items.data[0]?.price.recurring;
  const periodEnd = getStripeSubscriptionCurrentPeriodEnd(plan);
  return {
    billingInterval: membershipIntervalLabel(
      recurring?.interval ?? null,
      recurring?.interval_count ?? null,
    ),
    // A plan set to end has no next invoice.
    cost: plan.cancel_at_period_end ? null : await nextInvoiceCost(membership, plan.id),
    renewsAt: periodEnd === null ? null : new Date(periodEnd * 1000),
    cancelAtPeriodEnd: plan.cancel_at_period_end,
    running: true,
    pastDue: plan.status === "past_due",
    team: hasSeveralSeats(plan),
  };
}

/** The member's running plan from the new site, else from the old one, which
 * Rails still bills; else the plan that ended here, if any. */
export async function getMemberBilling(userId: string): Promise<MemberBilling | null> {
  const native = await getMembershipBillingSummary(userId);
  if (native?.running) return native;
  try {
    return (await importedBilling(userId)) ?? native;
  } catch (error) {
    // The page offers Support. A failed read is never "no plan".
    console.error("[billing] Old-site plan was not read", knownErrorCode(error));
    return native;
  }
}

export async function getMembershipBillingPortalUrl(userId: string, flow?: PortalFlow) {
  if (isReadOnlyBeta()) return null;
  try {
    const membership = await getStripeMembershipForUser(userId);
    // The same order as getMemberBilling: a running new-site plan, then an old one.
    if (!stripeSubscriptionGrantsAccess(membership?.stripeSubscription.status ?? "")) {
      const imported = await importedPortalUrl(userId, flow);
      if (imported) return imported;
    }
    if (!membership) return null;

    const customer = membership.stripeSubscription.customer;
    const customerId = typeof customer === "string" ? customer : customer.id;
    const subscriptionId = membership.stripeSubscription.id;
    // The cancel flow cancels immediately, so it is only for a plan Stripe's
    // own portal won't cancel: past_due, with no cancel already scheduled.
    if (
      flow === "cancel" &&
      (membership.stripeSubscription.status !== "past_due" ||
        membership.stripeSubscription.cancel_at_period_end)
    )
      return null;

    if (productionWriterRequested()) {
      // An adopted Rails team has no CourseBuilder membership tag on its customer.
      if (handoverState(membership.fields) === "adopted")
        return await adoptedOwnerPortal(
          { userId, customerId, subscriptionId, fields: membership.fields, flow },
          getEggheadMysqlPool(),
        );
      // Bought while signed out: the customer and plan carry the signup intent.
      if (isGuestPlan(membership.stripeSubscription.metadata))
        return await guestOwnerPortal(
          {
            userId,
            customerId,
            subscriptionId,
            planMetadata: membership.stripeSubscription.metadata,
            ...(flow ? { flow } : {}),
          },
          getEggheadMysqlPool(),
        );
      return flow
        ? await membershipPortal(
            membership.paymentsAdapter.stripe,
            customerId,
            subscriptionId,
            userId,
            flow,
          )
        : await membershipPortal(
            membership.paymentsAdapter.stripe,
            customerId,
            subscriptionId,
            userId,
          );
    }
    // Only the production writer opens the cancel flow: it alone runs the
    // adopted and teammate checks and pins the cancel profile.
    if (flow === "cancel") return null;
    return await membership.paymentsAdapter.getBillingPortalUrl(
      customerId,
      `${getSiteUrl()}/profile`,
    );
  } catch {
    return null;
  }
}
