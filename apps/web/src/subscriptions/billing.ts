import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { and, eq } from "drizzle-orm";

import { getMembershipStripeProvider, getSiteUrl } from "../coursebuilder/stripe-provider";
import { getEggheadDatabase } from "../db/adapter";
import { getEggheadMysqlPool } from "../db/local-docker";
import { knownErrorCode } from "../db/known-error-code";
import { stripeSubscriptionGrantsAccess } from "./access";
import { adoptedOwnerPortal } from "./adopted-portal";
import { guestOwnerPortal, isGuestPlan, ownsNativePlan } from "./guest-portal";
import {
  cancelable,
  getImportedMembership,
  importedPortalUrl,
  sharesPlan,
  type ImportedMembership,
} from "./imported-billing";
import { FixedMessageError } from "./alerts";
import { merchantCustomer, merchantSubscription, subscription } from "../db/schema";
import { isReadOnlyBeta } from "../runtime";
import { getBillingSubscriptionForUser } from "./status";
import { membershipPortal, type PortalFlow } from "./pilot";
import { handoverState, isHandedBack, isTeamSubscription } from "./team-contracts";
import { productionWriterRequested } from "./production";
import { verifiedVolumePrice } from "./volume-price";
import { proSeatCents } from "./public-offer";
import { getGrantPeriodEnd } from "./grants/provider-period";
import { getStripeSubscriptionCurrentPeriodEnd } from "./stripe";
import { formatStripeAmount } from "./stripe-amount";

export type MembershipBillingSummary = {
  billingInterval: string;
  cost: string | null;
  renewsAt: Date;
  cancelAtPeriodEnd: boolean;
  /** Stripe still bills this plan; false for one that ended. */
  running: boolean;
  /** The last payment failed. Our own cancel flow is the way to end such a plan. */
  pastDue: boolean;
  /** This same plan is a team's: signed-in, guest or adopted from Rails. For one the
   * old site bills: somebody else is on its account. Only the text beside Cancel needs
   * that, so it's read for a single past-due plan and is false for any other. */
  team: boolean;
  invoicePdfUrl: string | null;
};

/** What the profile shows. The interval and date are null for several plans on
 * one customer: no single one is true for all of them. */
export type MemberBilling = Pick<
  MembershipBillingSummary,
  "cost" | "cancelAtPeriodEnd" | "running" | "pastDue" | "team"
> & {
  lastPayment?: { amount: string; paidAt: Date };
  billingInterval: string | null;
  renewsAt: Date | null;
  /** `cost` is the next invoice's total, which can have tax or a one-time item in
   * it. It isn't the plan's price. */
  costIsNextInvoice?: boolean;
  /** One of several plans is past due. Cancel would end only that one, and the
   * member would still pay for the other. */
  supportCancels?: boolean;
  /** Beside a running plan from here: one the old site bills, or may bill. */
  oldPlan?: "running" | "unknown" | undefined;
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
    const itemQuantity = quantity && quantity > 0 ? quantity : 1;

    return formatStripeAmount(unitAmount * itemQuantity, currency);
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

/** A plan that ended is as good as none. One that runs has to be shown, so
 * failing to prove it is a failed read. */
function unreadable(status: string): null {
  if (stripeSubscriptionGrantsAccess(status))
    throw new FixedMessageError("A running membership could not be read");
  return null;
}

/** Null when this member has no plan here. Throws when it can't be read. */
export async function getStripeMembershipForUser(userId: string, teamId?: string) {
  const currentSubscription = teamId
    ? await getEggheadDatabase().query.subscription.findFirst({
        where: eq(subscription.id, teamId),
      })
    : await getBillingSubscriptionForUser(userId);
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
    return unreadable(currentSubscription.status);
  }

  const ownedMerchantCustomer = await db.query.merchantCustomer.findFirst({
    where: and(
      eq(merchantCustomer.id, storedMerchantSubscription.merchantCustomerId),
      eq(merchantCustomer.userId, userId),
    ),
  });
  if (
    !ownedMerchantCustomer ||
    (teamId &&
      (ownedMerchantCustomer.userId !== userId ||
        currentSubscription.id !== teamId ||
        ownedMerchantCustomer.id !== storedMerchantSubscription.merchantCustomerId))
  )
    return unreadable(currentSubscription.status);

  const stripeSubscription = await paymentsAdapter.getSubscription(
    storedMerchantSubscription.identifier,
  );

  const customer = stripeSubscription.customer;
  if (
    stripeSubscription.id !== storedMerchantSubscription.identifier ||
    (typeof customer === "string" ? customer : customer.id) !== ownedMerchantCustomer.identifier
  )
    return unreadable(stripeSubscription.status);
  return {
    paymentsAdapter,
    stripeSubscription,
    fields: currentSubscription.fields,
    organizationId: currentSubscription.organizationId,
    productId: currentSubscription.productId,
  };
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

type StripeSubscription = Awaited<ReturnType<StripePaymentAdapter["getSubscription"]>>;

/** Show the next charge, not the list price, while a discount outlasts this period. */
function renewalCents(
  listCents: number,
  discount: StripeSubscription["discount"] | undefined,
  renewsAt: number,
) {
  if (
    !discount ||
    discount.coupon.duration === "once" ||
    (discount.end !== null && discount.end <= renewsAt)
  )
    return listCents;
  const { percent_off, amount_off } = discount.coupon;
  const off = percent_off === null ? (amount_off ?? 0) : (listCents * percent_off) / 100;
  return Math.max(0, listCents - Math.round(off));
}

type StripeMembership = NonNullable<Awaited<ReturnType<typeof getStripeMembershipForUser>>>;

/** A running team handed back to Rails: its buttons here would refuse. */
function isBilledByRails(membership: StripeMembership | null) {
  return (
    membership !== null &&
    isHandedBack(membership.fields) &&
    stripeSubscriptionGrantsAccess(membership.stripeSubscription.status)
  );
}

/** Null when nobody could read it, too; `getMemberBilling` tells them apart. */
export async function getMembershipBillingSummary(
  userId: string,
): Promise<MembershipBillingSummary | null> {
  try {
    const membership = await getStripeMembershipForUser(userId);
    return membership ? await membershipSummary(membership) : null;
  } catch {
    return null;
  }
}

async function membershipSummary(
  membership: StripeMembership,
  includePdf = true,
): Promise<MembershipBillingSummary | null> {
  if (isHandedBack(membership.fields)) return null;
  const subscriptionItem = membership.stripeSubscription.items.data[0];
  const price = subscriptionItem?.price;
  const periodEnd = getStripeSubscriptionCurrentPeriodEnd(membership.stripeSubscription);
  if (!periodEnd || !Number.isFinite(periodEnd))
    return unreadable(membership.stripeSubscription.status);
  const invoicePdfUrl = includePdf
    ? await getLatestInvoicePdfUrl(
        membership.paymentsAdapter,
        membership.stripeSubscription.latest_invoice,
      )
    : null;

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
      seatCents === null
        ? null
        : renewalCents(
            seatCents * (subscriptionItem?.quantity || 1),
            membership.stripeSubscription.discount,
            periodEnd,
          ),
      price?.currency ?? null,
      1,
    ),
    renewsAt: new Date(periodEnd * 1000),
    cancelAtPeriodEnd: membership.stripeSubscription.cancel_at_period_end,
    running: stripeSubscriptionGrantsAccess(membership.stripeSubscription.status),
    pastDue: membership.stripeSubscription.status === "past_due",
    team: isTeamSubscription(membership.fields),
    invoicePdfUrl,
  };
}

/** Many old plans carry a discount for life, so the list price would be wrong.
 * `total` is after discounts and before any credit on the account, which would
 * make the plan look cheaper than it is.
 */
async function nextInvoiceCost(
  { payments }: Extract<ImportedMembership, { state: "open" }>,
  subscriptionId: string,
) {
  try {
    const next = await payments.stripe.invoices.retrieveUpcoming({ subscription: subscriptionId });
    return formatMembershipCost(next.total, next.currency, 1);
  } catch {
    // Unknown, without hiding the renewal date.
    return null;
  }
}

async function importedBilling(
  userId: string,
  membership: Extract<ImportedMembership, { state: "open" }>,
): Promise<MemberBilling | null> {
  const [plan, ...others] = membership.plans;
  if (!plan) return null;
  if (others.length > 0) {
    const pastDue = cancelable(membership.plans).length > 0;
    return {
      billingInterval: null,
      cost: null,
      renewsAt: null,
      cancelAtPeriodEnd: false,
      running: true,
      pastDue,
      team: false,
      ...(pastDue ? { supportCancels: true } : {}),
    };
  }
  const recurring = plan.items.data[0]?.price.recurring;
  // Some old teams gave up every seat and still renew, for nothing.
  const periodEnd = getGrantPeriodEnd(plan);
  return {
    billingInterval: membershipIntervalLabel(
      recurring?.interval ?? null,
      recurring?.interval_count ?? null,
    ),
    // A plan set to end has no next invoice.
    cost: plan.cancel_at_period_end ? null : await nextInvoiceCost(membership, plan.id),
    costIsNextInvoice: true,
    renewsAt: periodEnd === null ? null : new Date(periodEnd * 1000),
    cancelAtPeriodEnd: plan.cancel_at_period_end,
    running: true,
    pastDue: plan.status === "past_due",
    team: cancelable([plan]).length > 0 && (await sharesPlan(userId, plan)),
  };
}

/** A plan from the old site beside a running one from here. Its buttons stay with
 * Support, because one Manage button can't open both.
 */
async function oldPlanBeside(userId: string, newPlan: string): Promise<MemberBilling["oldPlan"]> {
  try {
    const old = await getImportedMembership(userId, newPlan);
    return old.state === "none" ? undefined : "running";
  } catch (error) {
    console.error("[billing] Old-site plan was not read", knownErrorCode(error));
    return "unknown";
  }
}

/** Only called for a single plan after the native or imported ownership check.
 * A new open invoice (or a failed renewal) is not proof of payment. */
async function lastPayment(
  payments: StripePaymentAdapter,
  plan: StripeMembership["stripeSubscription"],
): Promise<MemberBilling["lastPayment"]> {
  try {
    const customer = typeof plan.customer === "string" ? plan.customer : plan.customer.id;
    // Stripe sorts by creation time. An earlier invoice can be paid later.
    // Omit the amount if the history exceeds our bounded read.
    const limit = 1000;
    const invoices = await payments.stripe.invoices
      .list({ customer, subscription: plan.id, status: "paid", limit: 100 })
      .autoPagingToArray({ limit });
    if (invoices.length === limit) return undefined;
    let latest: MemberBilling["lastPayment"];
    for (const invoice of invoices) {
      const paid = invoice.status_transitions.paid_at;
      if (
        !paid ||
        invoice.status !== "paid" ||
        !Number.isSafeInteger(invoice.amount_paid) ||
        invoice.amount_paid <= 0 ||
        invoice.paid_out_of_band ||
        invoice.customer !== customer ||
        invoice.subscription !== plan.id
      )
        continue;
      const paidAt = new Date(paid * 1000);
      if (!Number.isFinite(paidAt.getTime()) || (latest && latest.paidAt >= paidAt)) continue;
      latest = { amount: formatStripeAmount(invoice.amount_paid, invoice.currency), paidAt };
    }
    return latest;
  } catch {
    // Invoice history can be unavailable even when the plan is readable.
    return undefined;
  }
}

/** The member's running plan from the new site, else from the old one, which
 * Rails still bills; else the plan that ended here, if any. Null means there is no
 * plan. `unavailable` means there is one, or may be, and only Support can say: the
 * read failed, or the lookup refused it.
 */
export async function getMemberBilling(
  userId: string,
  options: { includeLastPayment?: boolean } = {},
): Promise<MemberBilling | "unavailable" | null> {
  try {
    const membership = await getStripeMembershipForUser(userId);
    const native = membership ? await membershipSummary(membership, false) : null;
    if (membership && native?.running) {
      const oldPlan = await oldPlanBeside(userId, membership.stripeSubscription.id);
      if (oldPlan) return { ...native, oldPlan };
      const payment = options.includeLastPayment
        ? await lastPayment(membership.paymentsAdapter, membership.stripeSubscription)
        : undefined;
      return payment ? { ...native, lastPayment: payment } : native;
    }
    const imported = await getImportedMembership(userId);
    if (imported.state === "open") {
      const billing = await importedBilling(userId, imported);
      const [plan] = imported.plans;
      const payment =
        billing && options.includeLastPayment && plan && imported.plans.length === 1
          ? await lastPayment(imported.payments, plan)
          : undefined;
      return billing && payment ? { ...billing, lastPayment: payment } : billing;
    }
    if (imported.state === "refused" || isBilledByRails(membership)) return "unavailable";
    return native;
  } catch (error) {
    console.error("[billing] Membership was not read", knownErrorCode(error));
    return "unavailable";
  }
}

export async function getMembershipBillingPortalUrl(userId: string, flow?: PortalFlow) {
  if (isReadOnlyBeta()) return null;
  try {
    const membership = await getStripeMembershipForUser(userId);
    // The same order as getMemberBilling: a running new-site plan, then an old one.
    // An old plan that can't be opened never leads to the page of one that ended.
    const running = stripeSubscriptionGrantsAccess(membership?.stripeSubscription.status ?? "");
    if (!running || isBilledByRails(membership)) {
      const imported = await getImportedMembership(userId);
      if (imported.state === "open") return await importedPortalUrl(userId, imported, flow);
      if (imported.state === "refused" || isBilledByRails(membership)) return null;
    }
    if (!membership) return null;

    const customer = membership.stripeSubscription.customer;
    const customerId = typeof customer === "string" ? customer : customer.id;
    const subscriptionId = membership.stripeSubscription.id;
    // The cancel flow cancels immediately, so it is only for a plan whose payment
    // failed, with no cancel already scheduled.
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
      return await membershipPortal(
        membership.paymentsAdapter.stripe,
        customerId,
        subscriptionId,
        userId,
        flow,
        () => ownsNativePlan({ userId, customerId, subscriptionId }, getEggheadMysqlPool()),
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
