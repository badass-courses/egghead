import { z } from "zod";

import { reportSubscriptionReceipt, safeErrorSummary } from "./alerts";

// Policy (Piston, 2026-12-18, under Joel's JFDI; desk card egghead#bfe3f7cb): when
// the funds of a dispute on a CB-owned customer are withdrawn, CB cancels at once,
// matching hard_cancel! (all live subscriptions on the customer): Rails'
// `Account#hard_cancel!` from `ChargeDisputeFundsWithdrawnHandler` cancels every
// subscription on the account. So a customer who re-subscribed after the disputed
// charge, or who has two plans, loses each live egghead subscription. No refund,
// no proration credit, no final invoice and no customer email. Access then ends
// through the ordinary reconcile, because each status is terminal.

/** Stripe's parameters for the immediate cancel: no proration credit, no final invoice. */
export const DISPUTE_CANCEL_PARAMS = { prorate: false, invoice_now: false } as const;

/** The slice of the pinned Stripe client the cancel needs. */
export interface DisputeCancelStripe {
  readonly subscriptions: {
    retrieve(id: string): PromiseLike<unknown>;
    cancel(id: string, params: typeof DISPUTE_CANCEL_PARAMS): PromiseLike<unknown>;
    /** Auto-paginating, as the Stripe SDK's list result is. */
    list(params: { customer: string; status: "all"; limit: number }): AsyncIterable<unknown>;
  };
  readonly events: { retrieve(id: string): PromiseLike<unknown> };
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
 * Cancel one subscription at once, idempotently. The status is read first, like
 * the Rails user-deletion cancel, so a replay or a cancel that already landed is
 * `already-canceled`; a subscription Stripe no longer has is `missing`. Any other
 * Stripe error throws, so the Inngest step retries.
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

export type DisputeCancelPlan = {
  /** The disputed charge's subscription first, then every other live egghead one. */
  readonly subscriptionIds: string[];
  /** Live subscriptions on the customer that belong to another site; never touched. */
  readonly foreign: number;
};

/**
 * Which subscriptions the dispute cancels: the one the disputed charge resolved
 * to (even if already terminal, so its receipt says so), plus every non-terminal
 * subscription on the customer that passes the shared egghead tenant check, as the
 * customer-deleted path checks each one. Another site's subscription on the same
 * Stripe customer is counted and left alone. Stripe errors throw (the step retries).
 */
export async function disputeCancelPlan(
  stripe: DisputeCancelStripe,
  input: { stripeCustomerId: string | null; disputedSubscriptionId: string },
  isEgghead: (raw: unknown) => Promise<boolean>,
): Promise<DisputeCancelPlan> {
  const live = new Map<string, unknown>();
  if (input.stripeCustomerId !== null) {
    for await (const raw of stripe.subscriptions.list({
      customer: input.stripeCustomerId,
      status: "all",
      limit: 100,
    })) {
      const subscription = subscriptionStatusSchema.parse(raw);
      if (subscription.id !== input.disputedSubscriptionId && !TERMINAL.has(subscription.status))
        live.set(subscription.id, raw);
    }
  }
  const ids = [...live.keys()].toSorted();
  const egghead = await Promise.all(ids.map((id) => isEgghead(live.get(id))));
  return {
    subscriptionIds: [input.disputedSubscriptionId, ...ids.filter((_, index) => egghead[index])],
    foreign: egghead.filter((owned) => !owned).length,
  };
}

const disputeEventSchema = z.object({
  id: z.string().min(1),
  data: z.object({ object: z.object({ id: z.string().min(1) }) }),
});

/**
 * The dispute's id. The published signal carries it as `objectId`; a signal
 * without it (published before that field) falls back to the original Stripe
 * event's `data.object.id`, read by event id. The signal's own `stripeEvent`
 * names the subscription, so it can't supply the dispute.
 */
export async function disputeIdOf(
  stripe: DisputeCancelStripe,
  input: { stripeEventId: string; objectId: string | undefined },
) {
  if (input.objectId) return input.objectId;
  const event = disputeEventSchema.parse(await stripe.events.retrieve(input.stripeEventId));
  if (event.id !== input.stripeEventId) throw new Error("Stripe returned a different event");
  return event.data.object.id;
}

export type DisputeCancelReceipt = {
  readonly stripeEventId: string;
  readonly disputeId: string;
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
 * One support receipt and one structured JSON line per subscription, Stripe ids
 * only. Yolk's alarm joins the line to Rails' `egghead.ownership.dispute_cb_owned`
 * on `dispute_id`.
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
