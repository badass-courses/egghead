import { z } from "zod";

import { reportSubscriptionReceipt, safeErrorSummary, SubscriptionDataError } from "./alerts";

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

/**
 * The tenant check's verdict on one subscription. `unresolved` is a deterministic
 * data error (an unknown tenant, a catalogue conflict, an unreadable shape): a
 * retry can't change it, so it is skipped and reported, never cancelled.
 */
export type DisputeTenantVerdict = "egghead" | "foreign" | "unresolved";

/**
 * Run a tenant check and classify the result: `not-egghead` is foreign; any
 * other `SubscriptionDataError` or a schema failure is deterministic, so
 * `unresolved`; anything else (a Stripe outage, a timeout) rethrows to retry.
 */
export async function classifyTenantCheck(
  check: () => Promise<unknown>,
): Promise<DisputeTenantVerdict> {
  try {
    await check();
    return "egghead";
  } catch (error) {
    if (error instanceof SubscriptionDataError)
      return error.code === "not-egghead" ? "foreign" : "unresolved";
    if (error instanceof z.ZodError) return "unresolved";
    throw error;
  }
}

export type DisputeCancelPlan = {
  /** The disputed subscription's verdict; `missing` when Stripe no longer has it. */
  readonly disputed: DisputeTenantVerdict | "missing";
  /** What to cancel: the disputed subscription first (if egghead or missing), then egghead siblings. */
  readonly subscriptionIds: string[];
  /** Live siblings that belong to another site; never touched. */
  readonly foreign: string[];
  /** Live siblings whose tenant check failed deterministically; never touched. */
  readonly unresolved: string[];
  /** False when the routed event had no customer, so only the disputed subscription was considered. */
  readonly customerConsidered: boolean;
};

/**
 * Which subscriptions the dispute cancels, matching hard_cancel! (all live
 * subscriptions on the customer). Every candidate, the disputed subscription
 * included, passes the shared egghead tenant check, as the customer-deleted path
 * checks each one. The disputed subscription stays in the plan even when already
 * terminal, so its receipt says so. Only transient errors throw (the step
 * retries); a deterministic verdict never blocks the other cancels.
 */
export async function disputeCancelPlan(
  stripe: DisputeCancelStripe,
  input: { stripeCustomerId: string | null; disputedSubscriptionId: string },
  classify: (raw: unknown) => Promise<DisputeTenantVerdict>,
): Promise<DisputeCancelPlan> {
  const live = new Map<string, unknown>();
  let disputedRaw: unknown = undefined;
  if (input.stripeCustomerId !== null) {
    for await (const raw of stripe.subscriptions.list({
      customer: input.stripeCustomerId,
      status: "all",
      limit: 100,
    })) {
      const subscription = subscriptionStatusSchema.parse(raw);
      if (subscription.id === input.disputedSubscriptionId) disputedRaw = raw;
      else if (!TERMINAL.has(subscription.status)) live.set(subscription.id, raw);
    }
  }
  if (disputedRaw === undefined) {
    try {
      disputedRaw = await stripe.subscriptions.retrieve(input.disputedSubscriptionId);
    } catch (error) {
      if (!isResourceMissing(error)) throw error;
    }
  }
  const ids = [...live.keys()].toSorted();
  const [disputed, ...verdicts] = await Promise.all([
    disputedRaw === undefined ? ("missing" as const) : classify(disputedRaw),
    ...ids.map((id) => classify(live.get(id))),
  ]);
  const siblings = (verdict: DisputeTenantVerdict) =>
    ids.filter((_, index) => verdicts[index] === verdict);
  const cancelDisputed = disputed === "egghead" || disputed === "missing";
  return {
    disputed: disputed ?? "missing",
    subscriptionIds: [
      ...(cancelDisputed ? [input.disputedSubscriptionId] : []),
      ...siblings("egghead"),
    ],
    foreign: siblings("foreign"),
    unresolved: siblings("unresolved"),
    customerConsidered: input.stripeCustomerId !== null,
  };
}

/** The `dispute_id` logged when no trustworthy dispute id can be found. */
export const UNRESOLVED_DISPUTE_ID = "unresolved";
const DISPUTE_ID = /^(dp|du)_[A-Za-z0-9]+$/;

const disputeEventSchema = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({ object: z.object({ id: z.string().min(1) }) }),
});

/**
 * The dispute's id, or `unresolved`; this never throws, so it never blocks the
 * cancel. The published signal carries it as `objectId` (accepted only with a
 * `dp_` or `du_` prefix). A signal without one falls back to the original Stripe
 * event, read by id, accepted only when it is a `charge.dispute.funds_withdrawn`
 * whose object has that prefix. Stripe keeps events for 30 days, so an old replay's
 * read fails and the line says `unresolved`; `stripe_event_id` still pairs it.
 * The signal's own `stripeEvent` names the subscription, so it can't supply the dispute.
 */
export async function disputeIdOf(
  stripe: DisputeCancelStripe,
  input: { stripeEventId: string; objectId: string | undefined },
): Promise<string> {
  if (input.objectId !== undefined && DISPUTE_ID.test(input.objectId)) return input.objectId;
  try {
    const event = disputeEventSchema.parse(await stripe.events.retrieve(input.stripeEventId));
    return event.id === input.stripeEventId &&
      event.type === "charge.dispute.funds_withdrawn" &&
      DISPUTE_ID.test(event.data.object.id)
      ? event.data.object.id
      : UNRESOLVED_DISPUTE_ID;
  } catch {
    return UNRESOLVED_DISPUTE_ID;
  }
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
