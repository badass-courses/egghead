import { z } from "zod";

import {
  FixedMessageError,
  reportSubscriptionAlert,
  reportSubscriptionReceipt,
  reportSubscriptionWarning,
  safeErrorSummary,
  SubscriptionDataError,
} from "./alerts";

// Policy (Piston, 2026-12-18, under Joel's JFDI; desk card egghead#bfe3f7cb): when
// the funds of a dispute on an egghead plan are withdrawn, CB cancels at once,
// matching hard_cancel! (all live subscriptions on the customer): Rails'
// `Account#hard_cancel!` from `ChargeDisputeFundsWithdrawnHandler` cancels every
// subscription on the account. So a customer who re-subscribed after the disputed
// charge, or who has two plans, loses each live egghead subscription. No refund,
// no proration credit, no final invoice and no customer email. Access then ends
// through the ordinary reconcile, because each status is terminal.
//
// Since 2026-12-30 that includes customers Rails still bills (Piston). Rails may end the
// same plan at the same moment. Whoever comes second finds it over, and that's fine.
//
// Web finds the plans. Builder ends them, one signed request for each, after it has
// proved the dispute, its money, the customer and the plan from Stripe itself
// (apps/builder-egghead/src/server/membership/dispute-cancel.ts).

/** The signal that a dispute's money has left us. */
export const DISPUTE_CANCEL_SIGNAL = "charge.dispute.funds_withdrawn";

/** The slice of the pinned Stripe client the plan needs. Reads only. */
export interface DisputeCancelStripe {
  readonly subscriptions: {
    retrieve(id: string): PromiseLike<unknown>;
    /** Auto-paginating, as the Stripe SDK's list result is. */
    list(params: { customer: string; status: "all"; limit: number }): AsyncIterable<unknown>;
  };
  readonly events: { retrieve(id: string): PromiseLike<unknown> };
}

/** What builder answers. `money-returned`: the dispute was won, so the plan runs on.
 * Anything else is a refusal. */
export const BUILDER_DISPUTE_ANSWERS = ["cancelled", "already-canceled", "money-returned"] as const;
/** `missing`: Stripe told web itself that it has no such plan. */
export const DISPUTE_CANCEL_OUTCOMES = [...BUILDER_DISPUTE_ANSWERS, "missing"] as const;
export type DisputeCancelOutcome = (typeof DISPUTE_CANCEL_OUTCOMES)[number];

/** What a person reads when the bank didn't keep the money. */
export const DISPUTE_MONEY_RETURNED =
  "The dispute's money came back, so the plan wasn't ended. Nothing to cancel; have a look.";
/** What a person reads when a dispute came while membership changes were off. */
export const DISPUTE_WRITES_BLOCKED =
  "A dispute came while membership changes were off, and nothing tries again. First check in Stripe that the disputed payment was for egghead and that the money is still gone. Then follow the dispute steps in CHECKOUT.md for all the customer's egghead plans, except ones bought after the money was taken.";

export type DisputeCancelRequest = {
  readonly disputeId: string;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string;
};
/** Builder's half (builder-payments.ts). Throws on a refusal or no answer. */
export type AskBuilderToEnd = (input: {
  readonly disputeId: string;
  readonly customerId: string;
  readonly subscriptionId: string;
}) => Promise<(typeof BUILDER_DISPUTE_ANSWERS)[number]>;

const subscriptionStatusSchema = z.object({ id: z.string().min(1), status: z.string().min(1) });

/** Statuses Stripe can no longer cancel; the subscription grants nothing. */
export const ENDED_PLAN_STATUSES = new Set(["canceled", "incomplete_expired"]);

function isResourceMissing(error: unknown) {
  return safeErrorSummary(error).code === "resource_missing";
}

async function currentStatus(stripe: DisputeCancelStripe, id: string) {
  const subscription = subscriptionStatusSchema.parse(await stripe.subscriptions.retrieve(id));
  if (subscription.id !== id) throw new Error("Stripe returned a different subscription");
  return subscription.status;
}

/** What a person reads when the retries run out. The dispute comes first: the
 * member may be in the right. */
function notEnded(): never {
  throw new FixedMessageError(
    "A plan wasn't ended after a dispute. First check in Stripe that the disputed payment was for egghead and that the money is still gone. Then follow the dispute steps in CHECKOUT.md for all the customer's egghead plans, except ones bought after the money was taken.",
  );
}

/** Say in the log why Stripe couldn't be read, then what a person has to do. */
export function notRead(
  code: "dispute-plan-unread" | "dispute-status-unread",
  error: unknown,
  ids: Record<string, string | null>,
): never {
  const { name, type, code: errorCode } = safeErrorSummary(error);
  reportSubscriptionWarning(code, { ...ids, name, type, code: errorCode });
  return notEnded();
}

/**
 * End one subscription at once, idempotently, through builder. The status is read
 * first, like the Rails user-deletion cancel, so a replay or a cancel that already
 * landed is `already-canceled`; a subscription Stripe no longer has is `missing`.
 * A refusal or no answer throws `notEnded`, so the Inngest step retries
 * and then alerts. It never counts as done.
 */
export async function cancelDisputedSubscription(
  stripe: DisputeCancelStripe,
  { disputeId, stripeCustomerId, stripeSubscriptionId }: DisputeCancelRequest,
  askBuilder: AskBuilderToEnd,
): Promise<DisputeCancelOutcome> {
  // Nobody looked for the customer's other plans, so this one's status doesn't settle it.
  if (stripeCustomerId === null) notEnded();
  try {
    if (ENDED_PLAN_STATUSES.has(await currentStatus(stripe, stripeSubscriptionId)))
      return "already-canceled";
  } catch (error) {
    if (isResourceMissing(error)) return "missing";
    return notRead("dispute-status-unread", error, { disputeId, stripeSubscriptionId });
  }
  // Builder can't prove a dispute it can't look up. A person has to.
  if (disputeId === UNRESOLVED_DISPUTE_ID) notEnded();
  try {
    return await askBuilder({
      disputeId,
      customerId: stripeCustomerId,
      subscriptionId: stripeSubscriptionId,
    });
  } catch {
    // Its answer can get lost after the plan has ended.
    const status = await currentStatus(stripe, stripeSubscriptionId).catch(() => null);
    if (status !== null && ENDED_PLAN_STATUSES.has(status)) return "already-canceled";
    return notEnded();
  }
}

/**
 * The tenant check's verdict on one subscription. `unresolved` is any error that
 * is not known-transient (see `isTransientStripeError`): a data error other than
 * `not-egghead`, a Stripe 4xx other than 409 or 429, a malformed list item, an unreadable shape or a
 * bug. A retry can't change it, so it is skipped and reported, never cancelled.
 */
export type DisputeTenantVerdict = "egghead" | "foreign" | "unresolved";

const TRANSIENT_STRIPE_TYPES = new Set([
  "StripeConnectionError",
  "StripeAPIError",
  "StripeRateLimitError",
]);
/** Socket and DNS failures, and undici's timeouts: no HTTP status was ever received. */
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const NETWORK_NAMES = new Set(["AbortError", "TimeoutError"]);

function isTransientShape(error: object) {
  const { type, code, name } = safeErrorSummary(error);
  if (type !== null && TRANSIENT_STRIPE_TYPES.has(type)) return true;
  const status: unknown = Reflect.get(error, "statusCode");
  // 409 is Stripe's idempotency or lock conflict; a later attempt succeeds.
  if (typeof status === "number") return status >= 500 || status === 429 || status === 409;
  return (code !== null && NETWORK_CODES.has(code)) || NETWORK_NAMES.has(name);
}

/**
 * Only these errors are worth a retry: Stripe's connection, API and rate-limit
 * errors, any 5xx, 429 or 409, and a network or timeout failure that never got
 * a status. `safeErrorSummary` reads only the top-level `code`, and undici
 * reports a timeout as `TypeError: fetch failed` with the code on `cause`, so
 * one level of `cause` is checked too. Everything else is deterministic.
 */
export function isTransientStripeError(error: unknown) {
  if (typeof error !== "object" || error === null) return false;
  if (isTransientShape(error)) return true;
  const cause: unknown = Reflect.get(error, "cause");
  return typeof cause === "object" && cause !== null && isTransientShape(cause);
}

/**
 * Run a tenant check and classify the result: `not-egghead` is foreign; a
 * known-transient error rethrows so the step retries; anything else (another
 * data error, a Stripe 4xx other than 409 or 429, a `TypeError`, a schema failure) is `unresolved`,
 * because a retry can't change it and it must never block the other cancels.
 */
export async function classifyTenantCheck(
  check: () => Promise<unknown>,
): Promise<DisputeTenantVerdict> {
  try {
    await check();
    return "egghead";
  } catch (error) {
    if (error instanceof SubscriptionDataError && error.code === "not-egghead") return "foreign";
    if (isTransientStripeError(error)) throw error;
    return "unresolved";
  }
}

export type DisputeCancelPlan = {
  /** The disputed subscription's verdict; `missing` when Stripe no longer has it. */
  readonly disputed: DisputeTenantVerdict | "missing";
  /**
   * What to cancel: the disputed subscription first, then the live egghead
   * siblings. Empty unless the disputed subscription is egghead or missing.
   */
  readonly subscriptionIds: string[];
  /** Every live egghead sibling, whether or not the plan cancels it. */
  readonly eggheadSiblings: string[];
  /** Live siblings that belong to another site; never touched. */
  readonly foreign: string[];
  /** Live siblings whose tenant check or list shape failed deterministically; never touched. */
  readonly unresolved: string[];
  /** List items with no readable id; never touched. */
  readonly unresolvedUnnamed: number;
  /** False when the routed event had no customer, so only the disputed subscription was considered. */
  readonly customerConsidered: boolean;
  /**
   * Set when the customer's subscriptions couldn't be listed for a
   * deterministic reason (a 404 for a deleted customer, a 400 or a 403): no
   * sibling was considered, and the summary says why.
   */
  readonly siblingsUnlisted: ReturnType<typeof safeErrorSummary> | null;
};

const listItemIdSchema = z.object({ id: z.string().min(1) });

/**
 * Which subscriptions the dispute cancels, matching hard_cancel! (all live
 * subscriptions on the customer). Every candidate, the disputed subscription
 * included, passes the shared egghead tenant check, as the customer-deleted path
 * checks each one. Siblings are cancelled only when the disputed subscription is
 * egghead (or gone): a dispute on another site's charge never costs egghead
 * access. The disputed subscription stays in the plan even when already terminal,
 * so its receipt says so. A list item that fails to parse is unresolved, never a
 * throw. Only transient errors throw (the step retries).
 */
export async function disputeCancelPlan(
  stripe: DisputeCancelStripe,
  input: { stripeCustomerId: string | null; disputedSubscriptionId: string },
  classify: (raw: unknown) => Promise<DisputeTenantVerdict>,
): Promise<DisputeCancelPlan> {
  const live = new Map<string, unknown>();
  const malformed = new Set<string>();
  let unresolvedUnnamed = 0;
  let disputedRaw: unknown = undefined;
  let disputedMalformed = false;
  let siblingsUnlisted: ReturnType<typeof safeErrorSummary> | null = null;
  if (input.stripeCustomerId !== null) {
    try {
      for await (const raw of stripe.subscriptions.list({
        customer: input.stripeCustomerId,
        status: "all",
        limit: 100,
      })) {
        const subscription = subscriptionStatusSchema.safeParse(raw);
        if (subscription.success) {
          if (subscription.data.id === input.disputedSubscriptionId) disputedRaw = raw;
          else if (!ENDED_PLAN_STATUSES.has(subscription.data.status))
            live.set(subscription.data.id, raw);
          continue;
        }
        const named = listItemIdSchema.safeParse(raw);
        if (!named.success) unresolvedUnnamed++;
        else if (named.data.id === input.disputedSubscriptionId) disputedMalformed = true;
        else malformed.add(named.data.id);
      }
    } catch (error) {
      if (isTransientStripeError(error)) throw error;
      // A deterministic list failure (a deleted customer's 404 weeks later, a 400
      // or a 403) must not block the disputed cancel: drop the partial page and
      // go on as if there were no customer, with the reason for the alert.
      live.clear();
      malformed.clear();
      unresolvedUnnamed = 0;
      disputedRaw = undefined;
      disputedMalformed = false;
      siblingsUnlisted = safeErrorSummary(error);
    }
  }
  let disputedRetrieveFailed = false;
  if (disputedRaw === undefined && !disputedMalformed) {
    try {
      const retrieved: unknown = await stripe.subscriptions.retrieve(input.disputedSubscriptionId);
      // Bound to the requested id, as `currentStatus` is: a different (or
      // unreadable) id is unresolved, so it never authorises a sibling cancel.
      const bound = listItemIdSchema.safeParse(retrieved);
      if (bound.success && bound.data.id === input.disputedSubscriptionId) disputedRaw = retrieved;
      else disputedRetrieveFailed = true;
    } catch (error) {
      // resource_missing is `missing`; a transient error retries; anything else
      // (a 403, a 400) is unresolved, so nothing is cancelled.
      if (isTransientStripeError(error)) throw error;
      disputedRetrieveFailed = !isResourceMissing(error);
    }
  }
  // A malformed row wins over a well-formed row with the same id: never cancel it.
  const ids = [...live.keys()].filter((id) => !malformed.has(id)).toSorted();
  const [disputed, verdicts] = await Promise.all([
    disputedMalformed || disputedRetrieveFailed
      ? ("unresolved" as const)
      : disputedRaw === undefined
        ? ("missing" as const)
        : classify(disputedRaw),
    Promise.all(ids.map((id) => classify(live.get(id)))),
  ]);
  const siblings = (verdict: DisputeTenantVerdict) =>
    ids.filter((_, index) => verdicts[index] === verdict);
  const eggheadSiblings = siblings("egghead");
  const cancel = disputed === "egghead" || disputed === "missing";
  return {
    disputed,
    subscriptionIds: cancel ? [input.disputedSubscriptionId, ...eggheadSiblings] : [],
    eggheadSiblings,
    foreign: siblings("foreign"),
    unresolved: [...siblings("unresolved"), ...malformed].toSorted(),
    unresolvedUnnamed,
    customerConsidered: input.stripeCustomerId !== null,
    siblingsUnlisted,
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
      event.type === DISPUTE_CANCEL_SIGNAL &&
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
  /** Who bills the customer. For `rails`, Rails handles the same dispute itself. */
  readonly owner: "rails" | "cb";
};

/** The structured line's `event`. A missing subscription counts as already gone. */
export function disputeCancelEventName(outcome: Exclude<DisputeCancelOutcome, "money-returned">) {
  return outcome === "cancelled"
    ? "subscription.dispute_cancelled"
    : "subscription.dispute_already_canceled";
}

/**
 * One support receipt and one structured JSON line per subscription, Stripe ids
 * only. Yolk's alarm joins the line to Rails' `egghead.ownership.dispute_cb_owned`
 * on `dispute_id`. Rails writes that one only for a customer we own, so `owner` tells the
 * alarm which lines have a partner. A plan that runs on because the money came back gets
 * an alert instead, and no line that says it ended.
 */
export function reportDisputeCancel(receipt: DisputeCancelReceipt) {
  const ids = {
    stripe_event_id: receipt.stripeEventId,
    dispute_id: receipt.disputeId,
    stripe_subscription_id: receipt.stripeSubscriptionId,
    stripe_customer_id: receipt.stripeCustomerId,
    owner: receipt.owner,
  };
  if (receipt.outcome === "money-returned") {
    reportSubscriptionAlert("dispute-money-returned", { ...ids, message: DISPUTE_MONEY_RETURNED });
    return;
  }
  reportSubscriptionReceipt("dispute-cancel", { ...ids, outcome: receipt.outcome });
  console.info(
    JSON.stringify({
      event: disputeCancelEventName(receipt.outcome),
      ...ids,
      outcome: receipt.outcome,
    }),
  );
}
