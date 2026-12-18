import { z } from "zod";

import { reportSubscriptionReceipt, safeErrorSummary } from "./alerts";

// Policy (Piston, 2026-12-18, under Joel's JFDI; desk card egghead#bfe3f7cb): when
// the funds of a dispute on a CB-owned subscription are withdrawn, CB cancels that
// subscription immediately, matching Rails (`Account#hard_cancel!` from
// `ChargeDisputeFundsWithdrawnHandler`). No refund, no proration credit, no final
// invoice and no customer email. Access then ends through the ordinary reconcile,
// because the subscription's status is terminal.

/** Stripe's parameters for the immediate cancel: no proration credit, no final invoice. */
export const DISPUTE_CANCEL_PARAMS = { prorate: false, invoice_now: false } as const;

/** The slice of the Stripe client the cancel needs. */
export interface DisputeCancelStripe {
  readonly subscriptions: {
    retrieve(id: string): PromiseLike<unknown>;
    cancel(id: string, params: typeof DISPUTE_CANCEL_PARAMS): PromiseLike<unknown>;
  };
}

export const DISPUTE_CANCEL_OUTCOMES = ["cancelled", "already-canceled", "missing"] as const;
export type DisputeCancelOutcome = (typeof DISPUTE_CANCEL_OUTCOMES)[number];

const subscriptionStatusSchema = z.object({ id: z.string().min(1), status: z.string().min(1) });

/** Statuses Stripe can no longer cancel; the subscription grants nothing. */
const TERMINAL = new Set(["canceled", "incomplete_expired"]);

function isResourceMissing(error: unknown) {
  return safeErrorSummary(error).code === "resource_missing";
}

async function currentStatus(stripe: DisputeCancelStripe, id: string) {
  const subscription = subscriptionStatusSchema.parse(await stripe.subscriptions.retrieve(id));
  if (subscription.id !== id) throw new Error("Stripe returned a different subscription");
  return subscription.status;
}

/**
 * Cancel a disputed subscription at once, idempotently. The status is read first,
 * like the Rails user-deletion cancel, so a replay or a cancel that already landed
 * is `already-canceled`; a subscription Stripe no longer has is `missing`. Any
 * other Stripe error throws, so the Inngest step retries.
 */
export async function cancelDisputedSubscription(
  stripe: DisputeCancelStripe,
  stripeSubscriptionId: string,
): Promise<DisputeCancelOutcome> {
  try {
    if (TERMINAL.has(await currentStatus(stripe, stripeSubscriptionId))) return "already-canceled";
  } catch (error) {
    if (isResourceMissing(error)) return "missing";
    throw error;
  }
  try {
    await stripe.subscriptions.cancel(stripeSubscriptionId, DISPUTE_CANCEL_PARAMS);
    return "cancelled";
  } catch (error) {
    if (isResourceMissing(error)) return "missing";
    // A concurrent cancel can win between the read and this call.
    const status = await currentStatus(stripe, stripeSubscriptionId).catch(() => null);
    if (status !== null && TERMINAL.has(status)) return "already-canceled";
    throw error;
  }
}

export type DisputeCancelReceipt = {
  readonly stripeEventId: string;
  readonly disputeId: string | null;
  readonly stripeSubscriptionId: string;
  readonly stripeCustomerId: string | null;
  readonly outcome: DisputeCancelOutcome;
};

/** The structured line's `event`. A missing subscription counts as already gone. */
export function disputeCancelEventName(outcome: DisputeCancelOutcome) {
  return outcome === "cancelled"
    ? "subscription.dispute_cancelled"
    : "subscription.dispute_already_canceled";
}

/**
 * One support receipt and one structured JSON line, Stripe ids only. Yolk's alarm
 * joins the line to Rails' `egghead.ownership.dispute_cb_owned` on `dispute_id`.
 */
export function reportDisputeCancel(receipt: DisputeCancelReceipt) {
  const ids = {
    stripe_event_id: receipt.stripeEventId,
    dispute_id: receipt.disputeId,
    stripe_subscription_id: receipt.stripeSubscriptionId,
    stripe_customer_id: receipt.stripeCustomerId,
  };
  reportSubscriptionReceipt("dispute-cancel", { ...ids, outcome: receipt.outcome });
  console.info(
    JSON.stringify({
      event: disputeCancelEventName(receipt.outcome),
      ...ids,
      outcome: receipt.outcome,
    }),
  );
}
