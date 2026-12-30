import { membershipTopic } from "../subscriptions/membership-events";
import { z } from "zod";

import {
  cancelDisputedStripeSubscription,
  planStripeDisputeCancel,
  retrieveStripeEventCreatedAt,
  getMembershipStripeProvider,
} from "../coursebuilder/stripe-provider";
import {
  DISPUTE_CANCEL_OUTCOMES,
  DISPUTE_CANCEL_SIGNAL,
  DISPUTE_WRITES_BLOCKED,
  notRead,
  reportDisputeCancel,
  type DisputeCancelPlan,
  type DisputeCancelOutcome,
  type DisputeCancelRequest,
} from "../subscriptions/dispute-cancel";
import {
  reportSubscriptionAlert,
  reportSubscriptionSkip,
  reportSubscriptionReceipt,
  reportSubscriptionWarning,
  safeFixedErrorMessage,
  SUBSCRIPTION_DATA_ERROR_CODES,
  SubscriptionDataError,
} from "../subscriptions/alerts";
import { subscriptionSnapshotSchema, type SubscriptionSnapshot } from "../subscriptions/lifecycle";
import {
  courseBuilderOwnsCustomerNow,
  decideEventOwnership,
  DeletedCustomerPendingError,
  routedEventSchema,
  type LiveCustomerOwnership,
  type RoutedEvent,
} from "../subscriptions/ownership-seam";
import { loadStripeSubscriptionSnapshot } from "../subscriptions/stripe-billing";
import { getSubscriptionStore, type ReconcileOwnership } from "../subscriptions/store";
import {
  BILLING_SIGNAL_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
} from "../subscriptions/webhook-contract";
import { membershipDeliveryAllowed } from "../subscriptions/write-policy";
import { hasCheckoutReceipt, heldCheckoutSince } from "../subscriptions/checkout-receipts";
import { stripeSubscriptionGrantsAccess } from "../subscriptions/access";

/**
 * A handed-over team (team seats S5) has no checkout metadata, so it never
 * takes the checkout retry in handleSubscriptionBillingEvent. While CB owns its
 * customer and has no row yet, the billing function sleeps this long and
 * reconciles again, at most MAX_HANDED_OVER_ROW_WAITS times: 9 x 15 min =
 * 2 h 15 min. That is past a handback's flip (written 15 minutes ahead) and the
 * adoption runner's retries, so the wait ends with the row, with the handback,
 * or with an alert.
 */
export const HANDED_OVER_ROW_WAIT_MS = 15 * 60 * 1000;
export const MAX_HANDED_OVER_ROW_WAITS = 9;

/** A durable sleep before the given wait's re-check (Inngest `step.sleep`); holds no concurrency slot. */
export type WaitForHandedOverRow = (attempt: number) => Promise<unknown>;

/** The part of an Inngest step these handlers use; outputs are re-parsed after memoization. */
export type StepRun = (name: string, work: () => Promise<unknown>) => Promise<unknown>;

type ReconcileResult = Awaited<ReturnType<ReturnType<typeof getSubscriptionStore>["reconcile"]>>;
type SnapshotEvent = { id: string; kind: "subscription_update" | "subscription_deleted" };

/** Thrown while checkout has not written the local row yet; Inngest retries it. */
export class SubscriptionNotReadyError extends Error {
  constructor(message = "Local subscription is not ready for reconciliation") {
    super(message);
    this.name = "SubscriptionNotReadyError";
  }
}

export type SubscriptionBillingDeps = {
  now?: () => number;
  writesAllowed: () => boolean;
  /** Decide the event's owner once (ADR-0001 §3); runs inside a memoized step. */
  routeEvent: (input: {
    eventId: string;
    eventCreated?: number;
    stripeSubscriptionId: string;
    stripeCustomerId: string | null;
  }) => Promise<RoutedEvent>;
  loadSnapshot: (
    stripeSubscriptionId: string,
    event: SnapshotEvent & { createdAt?: number },
  ) => Promise<SubscriptionSnapshot>;
  reconcile: (
    snapshot: SubscriptionSnapshot,
    ownership: ReconcileOwnership,
  ) => Promise<ReconcileResult>;
  /** Whether CB owns the customer now, by its live timeline (not by the event's time). */
  ownsCustomerNow: LiveCustomerOwnership;
  /** End a disputed subscription at once, idempotently (subscriptions/dispute-cancel.ts). */
  cancelDisputedSubscription: (request: DisputeCancelRequest) => Promise<DisputeCancelOutcome>;
  /** The dispute's id and every live egghead subscription on the customer to cancel. */
  planDisputeCancel: (input: {
    stripeEventId: string;
    objectId: string | undefined;
    stripeCustomerId: string | null;
    disputedSubscriptionId: string;
  }) => Promise<{ disputeId: string } & DisputeCancelPlan>;
  /**
   * When the checkout function held this paid subscription with no row (its
   * `held` receipt, written with the park's alarm), in epoch ms. Null: not
   * held, or the receipt's time is unreadable. Omitted: never held.
   */
  checkoutHeldSince?: (stripeSubscriptionId: string) => Promise<number | null>;
};

/** A hold keeps its subscription's events quiet for 7 days. The shortest plan
 * is monthly, so a renewal on a hold nobody finished always alerts (Yolk, PR 252).
 * No trial can take its first charge inside the window either: Pro sells only
 * monthly, quarterly and yearly (`proInterval`), and builder refuses a price
 * with `trial_period_days` (apps/builder-egghead/src/server/membership/stripe.ts).
 * Anyone who adds a trial or a plan shorter than a month must revisit this
 * number (Opus, PR 252).
 */
export const HELD_QUIET_MS = 7 * 24 * 60 * 60 * 1000;
export const holdStillQuiet = (heldAt: number, nowMs: number) =>
  nowMs >= heldAt && nowMs - heldAt < HELD_QUIET_MS;

const subscriptionCustomerSchema = z.object({
  customer: z.union([z.string().min(1), z.object({ id: z.string().min(1) })]),
});

export const defaultSubscriptionBillingDeps: SubscriptionBillingDeps = {
  writesAllowed: membershipDeliveryAllowed,
  routeEvent: async ({ eventId, eventCreated, stripeSubscriptionId, stripeCustomerId }) => {
    const provider = getMembershipStripeProvider();
    if (!provider) throw new Error("Stripe is not configured");
    // Published update events omit their creation time; read it at this boundary.
    const created = eventCreated ?? (await retrieveStripeEventCreatedAt(provider, eventId));
    const customer =
      stripeCustomerId ??
      subscriptionCustomerSchema.parse(
        await provider.options.paymentsAdapter.getSubscription(stripeSubscriptionId),
      ).customer;
    return decideEventOwnership({
      eventId,
      eventCreated: created,
      stripeCustomerId: typeof customer === "string" ? customer : customer.id,
    });
  },
  loadSnapshot: (stripeSubscriptionId, event) => {
    const provider = getMembershipStripeProvider();
    if (!provider) throw new Error("Stripe is not configured");
    return loadStripeSubscriptionSnapshot(provider, stripeSubscriptionId, event);
  },
  reconcile: async (snapshot, ownership) => {
    // A hold prevents a grant or renewal. A verified cancellation or loss of
    // payment still has to retire existing seats under the store's identity lock.
    if (
      stripeSubscriptionGrantsAccess(snapshot.status) &&
      (await hasCheckoutReceipt("identity-collision", snapshot.stripeSubscriptionId))
    )
      throw new SubscriptionDataError(
        "subscription-identity-collision",
        "Subscription needs identity repair",
      );
    return getSubscriptionStore().reconcile(snapshot, ownership);
  },
  ownsCustomerNow: courseBuilderOwnsCustomerNow,
  checkoutHeldSince: (stripeSubscriptionId) => heldCheckoutSince(stripeSubscriptionId),
  cancelDisputedSubscription: (request) => {
    const provider = getMembershipStripeProvider();
    if (!provider) throw new Error("Stripe is not configured");
    return cancelDisputedStripeSubscription(provider, request);
  },
  planDisputeCancel: (input) => {
    const provider = getMembershipStripeProvider();
    if (!provider) throw new Error("Stripe is not configured");
    return planStripeDisputeCancel(provider, input);
  },
};

const blockedSchema = z.object({
  status: z.literal("skipped"),
  reason: z.literal("writes-blocked"),
});
const disputeCancelStepSchema = z.union([
  z.object({ status: z.enum(DISPUTE_CANCEL_OUTCOMES) }),
  blockedSchema,
]);
const disputePlanStepSchema = z.union([
  z.object({
    status: z.literal("planned"),
    disputeId: z.string().min(1),
    disputed: z.enum(["egghead", "foreign", "unresolved", "missing"]),
    subscriptionIds: z.array(z.string().min(1)),
  }),
  blockedSchema,
]);

/**
 * Cancel every live egghead subscription on the routed customer, matching
 * hard_cancel! (all live subscriptions on the customer). The plan (the dispute's
 * id and each subscription's tenant verdict) is one memoized step; each cancel is
 * its own memoized step keyed by subscription id, so a retry or replay never
 * cancels twice. Receipts are logged inside steps, once. The write gate is read
 * again inside every step, on every attempt. Returns the disputed subscription's
 * outcome, or `not-cancelled` when its tenant check kept it out of the plan.
 */
async function disputeCancelSteps(
  run: StepRun,
  deps: SubscriptionBillingDeps,
  input: {
    stripeEventId: string;
    objectId: string | undefined;
    disputedSubscriptionId: string;
    stripeCustomerId: string | null;
    owner: RoutedEvent["stamp"]["owner"];
  },
) {
  const detail = {
    stripeEventId: input.stripeEventId,
    stripeSubscriptionId: input.disputedSubscriptionId,
  };
  const plan = disputePlanStepSchema.parse(
    await run("plan dispute cancel", async () => {
      const blocked = skipBlockedDispute(deps.writesAllowed, { ...detail, owner: input.owner });
      if (blocked) return blocked;
      const planned = await deps
        .planDisputeCancel(input)
        .catch((error: unknown) => notRead("dispute-plan-unread", error, detail));
      const planDetail = { ...detail, disputeId: planned.disputeId };
      if (!planned.customerConsidered)
        reportSubscriptionReceipt("dispute-cancel-no-customer", {
          ...planDetail,
          considered: "disputed subscription only",
        });
      // Siblings couldn't be listed (say, a deleted customer's 404): only the
      // disputed subscription was considered, so a person checks the rest. A
      // foreign dispute cancels nothing on egghead anyway, so that is a receipt.
      if (planned.siblingsUnlisted)
        (planned.disputed === "foreign" ? reportSubscriptionReceipt : reportSubscriptionAlert)(
          "dispute-cancel-siblings-unlisted",
          {
            ...planDetail,
            disputed: planned.disputed,
            errorName: planned.siblingsUnlisted.name,
            errorType: planned.siblingsUnlisted.type,
            errorCode: planned.siblingsUnlisted.code,
          },
        );
      // Siblings are cancelled only when the disputed subscription is egghead's:
      // a dispute on another site's charge never costs egghead access.
      const eggheadSiblingsLeft = planned.eggheadSiblings.join(",");
      if (planned.disputed === "foreign")
        reportSubscriptionReceipt("dispute-cancel-foreign-disputed", {
          ...planDetail,
          eggheadSiblingsLeft,
        });
      // A human decides whether these live egghead subscriptions should go.
      if (planned.disputed === "unresolved")
        reportSubscriptionAlert("dispute-cancel-disputed-unresolved", {
          ...planDetail,
          eggheadSiblingsLeft,
        });
      const skippedSiblings = {
        ...planDetail,
        foreign: planned.foreign.join(","),
        unresolved: planned.unresolved.join(","),
        unresolvedUnnamed: planned.unresolvedUnnamed,
      };
      // An unresolved sibling may be a live egghead subscription that survives the dispute.
      if (planned.unresolved.length > 0 || planned.unresolvedUnnamed > 0)
        reportSubscriptionAlert("dispute-cancel-siblings-skipped", skippedSiblings);
      else if (planned.foreign.length > 0)
        reportSubscriptionReceipt("dispute-cancel-siblings-skipped", skippedSiblings);
      return {
        status: "planned" as const,
        disputeId: planned.disputeId,
        disputed: planned.disputed,
        subscriptionIds: planned.subscriptionIds,
      };
    }),
  );
  if (plan.status === "skipped") return plan;
  // Every plan gets all its tries, also when another one is out of them.
  const failures: unknown[] = [];
  const settled = await Promise.allSettled(
    plan.subscriptionIds.map(async (stripeSubscriptionId) => ({
      stripeSubscriptionId,
      ...disputeCancelStepSchema.parse(
        await run(`cancel disputed subscription ${stripeSubscriptionId}`, async () => {
          // Each blocked step logs its own skip, so the record survives even if a
          // sibling step later exhausts its retries.
          const blocked = skipBlockedDispute(deps.writesAllowed, {
            stripeEventId: input.stripeEventId,
            disputeId: plan.disputeId,
            stripeSubscriptionId,
            owner: input.owner,
          });
          if (blocked) return blocked;
          const request = {
            disputeId: plan.disputeId,
            stripeCustomerId: input.stripeCustomerId,
            stripeSubscriptionId,
          };
          const outcome = await deps.cancelDisputedSubscription(request).catch((error: unknown) => {
            // The alert at the end names the disputed plan. This may be another one.
            reportSubscriptionWarning("dispute-plan-not-ended", {
              stripeEventId: input.stripeEventId,
              ...request,
            });
            throw error;
          });
          reportDisputeCancel({
            stripeEventId: input.stripeEventId,
            ...request,
            outcome,
            owner: input.owner,
          });
          return { status: outcome };
        }).catch((error: unknown) => {
          failures.push(error);
          throw error;
        }),
      ),
    })),
  );
  // The last failure, not the first. Inngest ends a run at once only for the step error
  // it handed over last. For any other one it tries the whole run again, and the alarm
  // would wait for that.
  if (failures.length > 0) throw failures.at(-1);
  const outcomes = settled.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  // A block that lands between the plan and the cancels stops the whole run.
  if (outcomes.some((outcome) => outcome.status === "skipped"))
    return { status: "skipped", reason: "writes-blocked" } as const;
  if (plan.disputed === "foreign" || plan.disputed === "unresolved")
    return { status: "not-cancelled" } as const;
  const disputed = outcomes.find(
    (outcome) => outcome.stripeSubscriptionId === input.disputedSubscriptionId,
  );
  if (!disputed || disputed.status === "skipped") throw new Error("Disputed cancel step missing");
  return { status: disputed.status };
}

const dataCodeSchema = z.enum(SUBSCRIPTION_DATA_ERROR_CODES);
const failedSchema = z.object({ ok: z.literal(false), code: dataCodeSchema });
const loadedSchema = z.union([
  z.object({ ok: z.literal(true), value: subscriptionSnapshotSchema }),
  failedSchema,
]);
const reconciledSchema = z.union([
  z.object({
    ok: z.literal(true),
    value: z.object({ status: z.string(), subscriptionId: z.string().nullable().optional() }),
  }),
  failedSchema,
]);

/** Data errors become a value, so the step completes instead of retrying. */
export async function captureDataError<T>(work: () => Promise<T>) {
  try {
    return { ok: true as const, value: await work() };
  } catch (error) {
    if (error instanceof SubscriptionDataError) return { ok: false as const, code: error.code };
    throw error;
  }
}

type Detail = Record<string, string | number | null | undefined>;

export function skipBlockedWrites(writesAllowed: () => boolean, detail: Detail) {
  if (writesAllowed()) return null;
  reportSubscriptionSkip("writes-blocked", detail);
  return { status: "skipped", reason: "writes-blocked" } as const;
}

/** A skipped dispute counts as handled, so nothing would try again: a person has to know. */
function skipBlockedDispute(writesAllowed: () => boolean, detail: Detail) {
  const blocked = skipBlockedWrites(writesAllowed, detail);
  if (blocked)
    reportSubscriptionAlert("dispute-cancel-writes-blocked", {
      ...detail,
      message: DISPUTE_WRITES_BLOCKED,
    });
  return blocked;
}

/** Decide ownership once in a memoized step; the stored stamp answers every retry. */
/**
 * Wait, durably, for a deleted customer's `customer.deleted` record: an Inngest
 * `waitForEvent` on DELETED_CUSTOMER_RECORDED_EVENT with an hourly timeout. A
 * waiting run holds no concurrency slot and spends no retries.
 */
export type WaitForDeletedCustomer = (attempt: number) => Promise<unknown>;

/** Hourly checks past Stripe's three-day window, after which routing falls back on its own. */
export const MAX_DELETED_CUSTOMER_WAITS = 80;

const pendingRouteSchema = z.object({ pending: z.literal("deleted-customer") });
const routeStepSchema = z.union([routedEventSchema, pendingRouteSchema]);

/**
 * Decide ownership in a memoized step. While a deleted customer's record has not
 * arrived (ADR-0001 §14 L2), the step records `pending` instead of failing, the
 * run waits, and a new step routes again. After Stripe's retry window the seam
 * routes to Rails with `alert=deleted-customer-unrecorded`, which ends the wait.
 * Without `wait` (or past the cap) the pending error is thrown, as before.
 */
export async function routeEventStep(
  run: StepRun,
  route: () => Promise<RoutedEvent>,
  wait?: WaitForDeletedCustomer,
  attempt = 0,
): Promise<RoutedEvent> {
  const name =
    attempt === 0 ? "route event ownership" : `route event ownership after wait ${attempt}`;
  const result = routeStepSchema.parse(
    await run(name, async () => {
      try {
        return await route();
      } catch (error) {
        if (wait && error instanceof DeletedCustomerPendingError)
          return { pending: "deleted-customer" as const };
        throw error;
      }
    }),
  );
  if (!("pending" in result)) return result;
  if (!wait || attempt >= MAX_DELETED_CUSTOMER_WAITS) throw new DeletedCustomerPendingError();
  await wait(attempt + 1);
  return routeEventStep(run, route, wait, attempt + 1);
}

/** Acknowledge an event the other side owns. */
export function skipNotOwned(routing: RoutedEvent, detail: Detail) {
  if (routing.stamp.owner === "cb") return null;
  reportSubscriptionSkip("not-owner", { ...detail, owner: routing.stamp.owner });
  return { status: "not-owner", owner: routing.stamp.owner } as const;
}

/** Load billing in a memoized step; unsupported Stripe data is acknowledged and alerted. */
export async function loadSnapshotStep(
  run: StepRun,
  load: () => Promise<SubscriptionSnapshot>,
  detail: Detail,
  name = "load current subscription billing",
) {
  const loaded = loadedSchema.parse(await run(name, () => captureDataError(load)));
  if (loaded.ok) return { snapshot: loaded.value, skipped: null };
  reportSubscriptionSkip(loaded.code, detail);
  return { snapshot: null, skipped: { status: "skipped", reason: loaded.code } as const };
}

/**
 * Reconcile in a memoized step. Only a missing local row for a subscription we
 * own throws (and retries); not-owner and bad data are acknowledged. With
 * `stillOwned`, the step reads ownership first, inside its own body, so every
 * Inngest retry of the step reads it again; not owned returns `handed-back`.
 * With `held`, a missing row that would retry is first checked against the
 * checkout's hold, on every attempt, since the event can arrive before the
 * park: a held one returns `held` instead of throwing. The caller decides
 * whether the hold still counts (under 7 days old).
 */
export async function reconcileStep(
  run: StepRun,
  name: string,
  reconcile: () => Promise<ReconcileResult>,
  detail: Detail,
  notReady: "retry" | "acknowledge" = "retry",
  stillOwned?: () => Promise<boolean>,
  held?: () => Promise<boolean>,
) {
  const outcome = reconciledSchema.parse(
    await run(name, async () => {
      if (stillOwned && !(await stillOwned()))
        return { ok: true as const, value: { status: "handed-back" } };
      const result = await captureDataError(reconcile);
      if (result.ok && result.value.status === "not-ready" && notReady === "retry") {
        if (held && (await held())) return { ok: true as const, value: { status: "held" } };
        throw new SubscriptionNotReadyError();
      }
      return result;
    }),
  );
  if (!outcome.ok) {
    reportSubscriptionSkip(outcome.code, detail);
    return { status: "skipped", reason: outcome.code } as const;
  }
  if (outcome.value.status === "not-owner") reportSubscriptionSkip("not-owner", detail);
  return outcome.value;
}

function objectField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/**
 * `onFailure` for the subscription functions: once Inngest gives up, say so.
 * A run that never found its local row gets `alert=not-ready-retries-exhausted`;
 * anything else gets `alert=retries-exhausted`. Only ids, the error name, and
 * a `FixedMessageError`'s fixed message (matched against the closed catalog
 * after Inngest serialization) are logged.
 */
export function alertOnRetriesExhausted({ error, event }: { error: unknown; event: unknown }) {
  const original = objectField(objectField(event, "data"), "event");
  const stripeEvent = objectField(objectField(original, "data"), "stripeEvent");
  const stripeEventId = objectField(stripeEvent, "id");
  // Name the subscription, so the desk can match the alert to the one it
  // canceled. Subscription events and the billing signals this app publishes
  // carry the subscription id there; a `sub_` check keeps any other object's id
  // (a receipt or renewal run's) out of the field.
  const objectId = objectField(objectField(stripeEvent, "data"), "object");
  const subscriptionId = objectField(objectId, "id");
  const name = objectField(error, "name");
  const message = objectField(error, "message");
  const fixedMessage = safeFixedErrorMessage(error, event);
  const notReady =
    name === "SubscriptionNotReadyError" ||
    (typeof message === "string" && message.includes("not ready for"));
  reportSubscriptionAlert(notReady ? "not-ready-retries-exhausted" : "retries-exhausted", {
    function:
      typeof objectField(original, "name") === "string"
        ? String(objectField(original, "name"))
        : null,
    stripeEventId: typeof stripeEventId === "string" ? stripeEventId : null,
    ...(typeof subscriptionId === "string" && /^sub_[A-Za-z0-9]+$/.test(subscriptionId)
      ? { stripeSubscriptionId: subscriptionId }
      : {}),
    error: typeof name === "string" ? name : "UnknownError",
    ...(fixedMessage !== null ? { message: fixedMessage } : {}),
  });
}

/** The same for a job on a timer. Its event names the timer, so the job names itself. */
export function alertScheduledOnRetriesExhausted(functionId: string) {
  return ({ error, event }: { error: unknown; event: unknown }) =>
    alertOnRetriesExhausted({
      error,
      event: {
        data: {
          error: objectField(objectField(event, "data"), "error"),
          event: { name: functionId },
        },
      },
    });
}

type ReconcileStepResult = Awaited<ReturnType<typeof reconcileStep>>;
type HandedOverWait =
  | { readonly kind: "reconciled"; readonly result: ReconcileStepResult }
  | { readonly kind: "not-owned" }
  | { readonly kind: "exhausted" };

/** Read the live timeline in its own memoized step, so every check is fresh. */
async function ownsNowStep(run: StepRun, name: string, owns: () => Promise<boolean>) {
  return z.boolean().parse(await run(name, owns));
}

/**
 * While CB owns the customer and has no local row, sleep and reconcile again.
 * Ownership is read before the first sleep (an unknown customer never waits)
 * and again inside every reconcile step, on every attempt, before reconciling
 * as CB: a handback that lands during a sleep or between a step's retries ends
 * the wait, and the event is acknowledged as before, even if a row has
 * appeared (Sol r1 B1; Macroscope, PR 188).
 */
async function awaitHandedOverRow(
  run: StepRun,
  input: {
    owns: () => Promise<boolean>;
    wait: WaitForHandedOverRow;
    reconcile: () => Promise<ReconcileResult>;
    detail: Detail;
  },
  attempt = 0,
): Promise<HandedOverWait> {
  if (attempt === 0) {
    if (!(await ownsNowStep(run, "check live ownership", input.owns))) return { kind: "not-owned" };
    return awaitHandedOverRow(run, input, 1);
  }
  await input.wait(attempt);
  // The ownership read runs inside the reconcile step, not as a step of its
  // own: a retried reconcile must not replay a memoized "CB owns it" from
  // before a handback (Macroscope, PR 188).
  const result = await reconcileStep(
    run,
    `reconcile subscription after handover wait ${attempt}`,
    input.reconcile,
    input.detail,
    "acknowledge",
    input.owns,
  );
  if (result.status === "handed-back") return { kind: "not-owned" };
  if (result.status !== "not-ready") return { kind: "reconciled", result };
  if (attempt >= MAX_HANDED_OVER_ROW_WAITS) return { kind: "exhausted" };
  return awaitHandedOverRow(run, input, attempt + 1);
}

export type SubscriptionBillingEvent = {
  name: string;
  data: {
    stripeEvent: {
      id: string;
      created?: number;
      data: { object: { id: string; customer?: unknown } };
    };
    routing?: unknown;
    /** `objectId` is the invoice, charge or dispute the signal is about. */
    signal?: { type: string; objectId?: string };
  };
};

/**
 * A subscription whose first invoice was never paid: a declined first card, or
 * someone testing cards. Stripe keeps it `incomplete` for 23 hours, then
 * `incomplete_expired`. A subscription that has paid is never `incomplete`, so
 * the status alone proves it. An event that says money moved contradicts the
 * status, so it is not covered.
 *
 * Quiet is safe because a payment sends its own events here:
 * `dispatchBillingSignal` publishes `invoice.paid` and
 * `invoice.payment_succeeded` for every CB-owned subscription. If it can't, it
 * alerts and answers non-2xx, so Stripe sends them again.
 */
function neverPaid(status: SubscriptionSnapshot["status"], signalType: string | undefined) {
  return (
    (status === "incomplete" || status === "incomplete_expired") &&
    (signalType === undefined ||
      signalType === "customer.subscription.created" ||
      signalType === "invoice.payment_failed")
  );
}

function customerOf(value: unknown) {
  if (typeof value === "string" && value) return value;
  const id = objectField(value, "id");
  return typeof id === "string" && id ? id : null;
}

/**
 * Handles `customer.subscription.updated`, the app-owned final cancellation, and
 * CB-owned dunning, refund and dispute signals (ADR-0001 §14 L4). For a plan Rails still
 * bills it does one thing only: end it when a dispute's money is withdrawn.
 */
export async function handleSubscriptionBillingEvent(
  event: SubscriptionBillingEvent,
  run: StepRun,
  deps: SubscriptionBillingDeps = defaultSubscriptionBillingDeps,
  waitForDeletedCustomer?: (stripeCustomerId: string, attempt: number) => Promise<unknown>,
  waitForHandedOverRow?: WaitForHandedOverRow,
) {
  const stripeEvent = event.data.stripeEvent;
  const stripeSubscriptionId = stripeEvent.data.object.id;
  const detail = { stripeEventId: stripeEvent.id, stripeSubscriptionId };
  const signal = event.name === membershipTopic(BILLING_SIGNAL_EVENT);
  const dispute = signal && event.data.signal?.type === DISPUTE_CANCEL_SIGNAL;
  const carried = routedEventSchema.safeParse(event.data.routing);
  const blocked = dispute
    ? skipBlockedDispute(deps.writesAllowed, { ...detail, owner: carried.data?.stamp.owner })
    : skipBlockedWrites(deps.writesAllowed, detail);
  if (blocked) return blocked;
  const deleted = event.name === membershipTopic(SUBSCRIPTION_DELETED_EVENT);
  // Deletions were routed at receipt; updates come from CourseBuilder's handler,
  // so they are routed here, once, in a memoized step.
  const stripeCustomerId = customerOf(stripeEvent.data.object.customer);
  const routing = carried.success
    ? carried.data
    : await routeEventStep(
        run,
        () =>
          deps.routeEvent({
            eventId: stripeEvent.id,
            ...(stripeEvent.created === undefined ? {} : { eventCreated: stripeEvent.created }),
            stripeSubscriptionId,
            stripeCustomerId,
          }),
        waitForDeletedCustomer && stripeCustomerId !== null
          ? (attempt) => waitForDeletedCustomer(stripeCustomerId, attempt)
          : undefined,
      );
  if (!dispute) {
    const notOwned = skipNotOwned(routing, detail);
    if (notOwned) return notOwned;
  }
  // Before the snapshot, so the reconcile below reads the terminal status and
  // retires access. Dispatch only publishes a signal that names a subscription.
  if (dispute) {
    const cancelled = await disputeCancelSteps(run, deps, {
      stripeEventId: stripeEvent.id,
      objectId: event.data.signal?.objectId,
      disputedSubscriptionId: stripeSubscriptionId,
      stripeCustomerId: routing.stripeCustomerId,
      owner: routing.stamp.owner,
    });
    if (cancelled.status === "skipped") return cancelled;
    // Rails billed them when the event came in, so nothing is reconciled here. The end of
    // each plan sends its own event. Whoever owns the customer by then ends the access from
    // that, for everybody on the plan, also if the customer has moved since.
    if (routing.stamp.owner !== "cb")
      return { status: "old-plan-dispute", outcome: cancelled.status } as const;
    // Stripe no longer has it, so there is nothing to load; the receipt says so.
    if (cancelled.status === "missing")
      return { status: "skipped", reason: "dispute-subscription-missing" } as const;
  }
  // The routed creation time is the event's own, so no second Stripe read.
  const snapshotEvent = {
    id: stripeEvent.id,
    kind: deleted ? ("subscription_deleted" as const) : ("subscription_update" as const),
    createdAt: routing.eventCreated,
  };
  const { snapshot, skipped } = await loadSnapshotStep(
    run,
    () => deps.loadSnapshot(stripeSubscriptionId, snapshotEvent),
    detail,
  );
  if (!snapshot) return skipped;
  // Only a new checkout can still be writing its first local row. Refunds,
  // disputes and dunning can refer to charges from before the handover.
  const canRaceCheckout =
    !signal ||
    ["invoice.paid", "invoice.payment_succeeded", "customer.subscription.created"].includes(
      event.data.signal?.type ?? "",
    );
  // CourseBuilder checkouts (signed-in, native guest teams and native guest
  // individuals) carry a validated checkout time before their row exists.
  // Only the absence of that clock permits the separate handover wait.
  const nativeCheckout = snapshot.checkoutCreatedAt !== undefined;
  const checkoutHeldSince = deps.checkoutHeldSince;
  const unpaid = neverPaid(snapshot.status, signal ? (event.data.signal?.type ?? "") : undefined);
  // A checkout event retries for its row at any age, so a payment late in a
  // long session still finds it (Yolk, PR 236). Inngest's retries bound it, and
  // an event that still has no row then alerts not-ready-retries-exhausted
  // naming its subscription. A waiting retry holds no concurrency slot. It does
  // not read Stripe again: the snapshot is its own memoized step, so a retry
  // reconciles the first read. That is safe because reconcileBilling ignores a
  // read older than the row's last observation and never reopens a canceled
  // row, so a late retry can't undo what later events wrote.
  const reconciled = await reconcileStep(
    run,
    "reconcile subscription",
    () => deps.reconcile(snapshot, { owner: "cb", stripeCustomerId: routing.stripeCustomerId }),
    detail,
    canRaceCheckout && nativeCheckout && !unpaid ? "retry" : "acknowledge",
    undefined,
    checkoutHeldSince
      ? async () => {
          const heldAt = await checkoutHeldSince(snapshot.stripeSubscriptionId);
          return heldAt !== null && holdStillQuiet(heldAt, deps.now?.() ?? Date.now());
        }
      : undefined,
  );
  // A held signup (parked, or otherwise held by the checkout function) has paid
  // and has no row on purpose; its park already alerted. Its own events say so
  // in a receipt instead of exhausting retries, for 7 days from the hold. Only
  // the retry path checks, so a refund still alerts unmatched-billing-signal,
  // and a payment on an expired session or a missed delivery, which leave no
  // held receipt, still alert. So does a renewal or cancel on an older hold: a
  // renewal means the buyer was charged again with no access.
  if (reconciled.status === "held") {
    reportSubscriptionReceipt("held-checkout", { ...detail, signal: event.data.signal?.type });
    return { status: "skipped", reason: "held-checkout" } as const;
  }
  if (reconciled.status === "not-ready") {
    // No row is due before a payment, and a payment sends its own events.
    if (unpaid) {
      // The type tells a burst of declined cards from one ordinary decline.
      reportSubscriptionReceipt("never-paid-subscription", {
        ...detail,
        signal: event.data.signal?.type,
      });
      return { status: "skipped", reason: "never-paid-subscription" } as const;
    }
    // Not a checkout: a handed-over team whose adoption has not written its row.
    const customer = routing.stripeCustomerId;
    const handedOver =
      waitForHandedOverRow && !nativeCheckout && customer !== null
        ? await awaitHandedOverRow(run, {
            owns: () => deps.ownsCustomerNow(customer, deps.now?.() ?? Date.now()),
            wait: waitForHandedOverRow,
            reconcile: () =>
              deps.reconcile(snapshot, { owner: "cb", stripeCustomerId: routing.stripeCustomerId }),
            detail,
          })
        : null;
    if (handedOver?.kind === "reconciled") return handedOver.result;
    // The receipt keeps the ids the desk replays from (s5 runner scope, hold after the marker).
    reportSubscriptionReceipt("no-local-subscription", {
      ...detail,
      signal: event.data.signal?.type,
    });
    if (handedOver?.kind === "exhausted")
      reportSubscriptionAlert("handed-over-row-wait-exhausted", detail);
    else if (!canRaceCheckout) reportSubscriptionAlert("unmatched-billing-signal", detail);
    return { status: "skipped", reason: "no-local-subscription" } as const;
  }
  return reconciled;
}
