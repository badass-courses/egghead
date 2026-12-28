import { fulfillTeamCheckout } from "../subscriptions/team-checkout-store";
import { recordHeldTeamOrder, reportTeamHoldUnrecorded } from "../subscriptions/team-hold";
import { getMembershipDatabase } from "../subscriptions/database";
import { teamCheckoutReady } from "../subscriptions/team-checkout-readback";
import { holdTeam } from "../subscriptions/team-fulfillment";
import { membershipTopic } from "../subscriptions/membership-events";
import { reportSubscriptionReceipt, checkoutSupportReference } from "../subscriptions/alerts";
import { RetryAfterError, type GetStepTools } from "inngest";
import { NEW_SUBSCRIPTION_CREATED_EVENT } from "@coursebuilder/core/events/commerce";
import { STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT } from "@coursebuilder/core/events/stripe";
import { STRIPE_CUSTOMER_SUBSCRIPTION_UPDATED_EVENT } from "@coursebuilder/core/events/stripe";
import { checkoutSessionCompletedEvent } from "@coursebuilder/core/schemas/stripe/checkout-session-completed";
import { z } from "zod";
import {
  checkoutFailureSession,
  reportSubscriptionSkip,
  safeErrorSummary,
  SUBSCRIPTION_DATA_ERROR_CODES,
} from "../subscriptions/alerts";
import {
  fulfillMembershipCheckout,
  type CheckoutReferences,
} from "../subscriptions/checkout-fulfillment";
import {
  reportCheckoutFailure,
  claimCheckoutReceipt,
  checkoutReceiptId,
  hasCheckoutReceipt,
} from "../subscriptions/checkout-receipts";
import { hasCheckoutSeat, hasCheckoutSeatForCustomer } from "../subscriptions/status";

import {
  getMembershipStripeProvider,
  retrieveTeamCheckoutSession,
} from "../coursebuilder/stripe-provider";
import type { SubscriptionSnapshot } from "../subscriptions/lifecycle";
import { decideEventOwnership, type RoutedEvent } from "../subscriptions/ownership-seam";
import { loadStripeSubscriptionSnapshot } from "../subscriptions/stripe-billing";
import { getSubscriptionStore, type ReconcileOwnership } from "../subscriptions/store";
import {
  BILLING_SIGNAL_EVENT,
  DELETED_CUSTOMER_RECORDED_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
} from "../subscriptions/webhook-contract";
import { membershipDeliveryAllowed } from "../subscriptions/write-policy";
import { inngest } from "./client";
import {
  fulfillNativeSignupCheckout,
  isNativeSignupCheckout,
} from "../signup/native-signup-fulfillment";
import { paidReturn, welcomeAnnouncedSignup } from "../signup/native-signup-welcome";
import {
  alertOnRetriesExhausted,
  HANDED_OVER_ROW_WAIT_MS,
  captureDataError,
  handleSubscriptionBillingEvent,
  defaultSubscriptionBillingDeps,
  loadSnapshotStep,
  reconcileStep,
  routeEventStep,
  skipBlockedWrites,
  skipNotOwned,
  type StepRun,
} from "./subscription-billing";

type ReconcileResult = Awaited<ReturnType<ReturnType<typeof getSubscriptionStore>["reconcile"]>>;

/** One hourly wait for a deleted customer's record (see `WaitForDeletedCustomer`). */
function waitForDeletionRecord(
  step: {
    waitForEvent: (
      name: string,
      options: {
        event: ReturnType<typeof membershipTopic<typeof DELETED_CUSTOMER_RECORDED_EVENT>>;
        timeout: string;
        if: string;
      },
    ) => Promise<unknown>;
  },
  stripeCustomerId: string,
  attempt: number,
) {
  return step.waitForEvent(`wait for deleted customer record ${attempt}`, {
    event: membershipTopic(DELETED_CUSTOMER_RECORDED_EVENT),
    timeout: "1h",
    if: `async.data.stripeCustomerId == ${JSON.stringify(stripeCustomerId)}`,
  });
}

const checkoutRows = z.object({
  team: z.literal(true).optional(),
  subscriptionId: z.string(),
  userId: z.string(),
  /** Set only by native signup fulfilment: the new member gets a welcome link. */
  signup: z.literal("native").optional(),
  /** Where that link leads. Never a reason to hold a paid order. */
  returnTo: z.string().optional().catch(undefined),
});
const checkoutResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: checkoutRows }),
  z.object({ ok: z.literal(false), code: z.enum(SUBSCRIPTION_DATA_ERROR_CODES) }),
]);

export type CheckoutCompletedDeps = {
  writesAllowed: () => boolean;
  reportFailure?: typeof reportCheckoutFailure;
  recordCollision?: (stripeSubscriptionId: string) => Promise<unknown>;
  /** Marks a held team order as paid and held. Never throws. */
  recordTeamHold?: (sessionId: string) => Promise<string>;
  routeEvent: (input: {
    eventId: string;
    eventCreated: number;
    stripeCustomerId: string;
  }) => Promise<RoutedEvent>;
  createRows: (
    session: CheckoutReferences,
    snapshot: SubscriptionSnapshot,
  ) => Promise<z.infer<typeof checkoutRows>>;
  announce: (
    sessionId: string,
    rows: z.infer<typeof checkoutRows>,
    stripeSubscriptionId: string,
  ) => Promise<"announced" | "already-announced" | "missing-seat">;
  loadSnapshot: (
    stripeSubscriptionId: string,
    event: { id: string; createdAt: number; kind: "checkout" },
  ) => Promise<SubscriptionSnapshot>;
  reconcile: (
    snapshot: SubscriptionSnapshot,
    ownership: ReconcileOwnership,
  ) => Promise<ReconcileResult>;
  /** Durable wait while the customer's `customer.deleted` record is pending. */
  waitForDeletedCustomer?: (stripeCustomerId: string, attempt: number) => Promise<unknown>;
};

/**
 * A completed subscription checkout: route by the customer's marker before any
 * row exists, create the rows, reconcile the first observation, and announce the
 * subscription unless that reconciliation found another owner or skipped
 * undecodable data. A newer invoice can grant the first seat before checkout
 * reconciles. The session receipt determines whether we still owe an announcement.
 */
export async function handleCheckoutSessionCompleted(
  stripeEventInput: unknown,
  run: StepRun,
  deps: CheckoutCompletedDeps,
) {
  // `held` names a paid subscription left with no row: its held receipt is
  // written after the alert line, so it always means the alert was logged
  // (CHECKOUT.md "What a held signup raises").
  const reportFailure = (reason: string, held?: string) =>
    run("record checkout access hold", async () => {
      await (deps.reportFailure ?? reportCheckoutFailure)(
        stripeEventInput,
        reason,
        undefined,
        held,
      );
      return { reason };
    });
  // The published schema cannot represent subscription-mode null references.
  // Acknowledge that permanent shape without creating membership rows.
  const missingReference = z
    .object({
      id: z.string(),
      type: z.literal("checkout.session.completed"),
      data: z.object({
        object: z.object({
          id: z.string(),
          mode: z.literal("subscription"),
          subscription: z.null().optional(),
        }),
      }),
    })
    .safeParse(stripeEventInput);
  if (missingReference.success) {
    const blocked = skipBlockedWrites(deps.writesAllowed, {
      stripeEventId: missingReference.data.id,
    });
    if (blocked) return blocked;
    await reportFailure("missing-subscription");
    return { status: "skipped", reason: "missing-subscription" } as const;
  }
  const stripeEvent = checkoutSessionCompletedEvent.parse(stripeEventInput);
  const stripeCheckoutSession = stripeEvent.data.object;
  const checkoutDetail = {
    stripeEventId: stripeEvent.id,
    stripeCheckoutSessionId: stripeCheckoutSession.id,
  };
  // A disabled writer acknowledges the event. Damaged active configuration retries.
  const blocked = skipBlockedWrites(deps.writesAllowed, checkoutDetail);
  if (blocked) return blocked;
  if (
    stripeCheckoutSession.mode !== "subscription" ||
    !["paid", "no_payment_required"].includes(stripeCheckoutSession.payment_status)
  )
    return { status: "skipped", reason: "unpaid-or-other-mode" } as const;
  const detail = {
    stripeEventId: stripeEvent.id,
    stripeSubscriptionId: stripeCheckoutSession.subscription,
  };
  // Route by the customer's ownership marker, once, before creating any
  // merchant, customer or subscription rows (ADR-0001 §2–3).
  const waitForDeletedCustomer = deps.waitForDeletedCustomer;
  const routing = await routeEventStep(
    run,
    () =>
      deps.routeEvent({
        eventId: stripeEvent.id,
        eventCreated: stripeEvent.created,
        stripeCustomerId: stripeCheckoutSession.customer,
      }),
    waitForDeletedCustomer
      ? (attempt) => waitForDeletedCustomer(stripeCheckoutSession.customer, attempt)
      : undefined,
  );
  const notOwned = skipNotOwned(routing, detail);
  if (notOwned) return notOwned;
  const loadBilling = () =>
    deps.loadSnapshot(stripeCheckoutSession.subscription, {
      id: stripeEvent.id,
      createdAt: stripeEvent.created,
      kind: "checkout",
    });
  // The alert comes first, so nothing about the record can cost us the hold.
  // A record step that runs out of retries says so, and the run still ends held.
  const hold = async (reason: string) => {
    await reportFailure(reason, stripeCheckoutSession.subscription);
    const { recordTeamHold } = deps;
    if (!recordTeamHold || !stripeCheckoutSession.metadata?.["egghead_team_evidence"]) return;
    try {
      await run("record held team order", async () => ({
        outcome: await recordTeamHold(stripeCheckoutSession.id),
      }));
    } catch (error) {
      const { name, type, code } = safeErrorSummary(error);
      reportTeamHoldUnrecorded(stripeCheckoutSession.id, "failed", { name, type, code });
    }
  };
  const { snapshot, skipped } = await loadSnapshotStep(run, loadBilling, detail);
  if (!snapshot) {
    if (skipped.reason !== "not-egghead") await hold(skipped.reason);
    return skipped;
  }
  // Capture permanent data errors *inside* a durable step. A thrown error
  // crossing the Inngest boundary loses its class and would be retried.
  const result = checkoutResult.parse(
    await run("store signed-in subscription checkout", () =>
      captureDataError(() => deps.createRows(stripeCheckoutSession, snapshot)),
    ),
  );
  if (!result.ok) {
    if (result.code === "subscription-identity-collision") {
      const record =
        deps.recordCollision ??
        ((id: string) => claimCheckoutReceipt("identity-collision", id, result.code));
      await run("record checkout identity collision", async () => {
        await record(snapshot.stripeSubscriptionId);
        return { recorded: true };
      });
    }
    await hold(result.code);
    reportSubscriptionSkip(result.code, detail);
    return { status: "skipped", reason: result.code } as const;
  }
  const rows = result.value;
  // A cancellation can reach the end of its retry window before the checkout
  // row exists. Once it is visible, refresh Stripe in a separate durable step.
  // Later cancellations can now find and lock the row themselves.
  const refreshed = await loadSnapshotStep(
    run,
    loadBilling,
    detail,
    "refresh billing after checkout commit",
  );
  if (!refreshed.snapshot) {
    if (refreshed.skipped.reason !== "not-egghead") await reportFailure(refreshed.skipped.reason);
    return refreshed.skipped;
  }
  const current = refreshed.snapshot;
  if (
    current.stripeSubscriptionId !== snapshot.stripeSubscriptionId ||
    current.stripeCustomerId !== snapshot.stripeCustomerId
  ) {
    await reportFailure("checkout-buyer-unverified");
    return { status: "skipped", reason: "checkout-buyer-unverified" } as const;
  }
  const reconciliation = await reconcileStep(
    run,
    "reconcile initial subscription",
    () => deps.reconcile(current, { owner: "cb", stripeCustomerId: routing.stripeCustomerId }),
    detail,
  );
  // Not owned or undecodable: acknowledge without announcing access.
  if (reconciliation.status === "not-owner" || reconciliation.status === "skipped") {
    if ("reason" in reconciliation) await reportFailure(reconciliation.reason);
    return reconciliation;
  }
  if (current.status === "canceled" || current.status === "incomplete_expired")
    return reconciliation;
  if (
    (await deps.announce(stripeCheckoutSession.id, rows, stripeCheckoutSession.subscription)) ===
    "missing-seat"
  ) {
    await reportFailure("checkout-seat-missing");
    return { status: "skipped", reason: "checkout-seat-missing" } as const;
  }
  if (reconciliation.status === "unchanged") return reconciliation;
  return {
    seatCount: current.seats,
    subscriptionId: rows.subscriptionId,
    status: current.status,
  };
}

/** A failed send after activation is an operations issue. Only open a buyer
 * hold for our own completed session with no confirmed activation.
 */
export async function alertOnCheckoutRetriesExhausted(input: { error: unknown; event: unknown }) {
  alertOnRetriesExhausted(input);
  if (!membershipDeliveryAllowed()) return;
  const failed = z
    .object({
      data: z.object({
        event: z.object({ data: z.object({ stripeEvent: z.unknown() }) }),
      }),
    })
    .safeParse(input.event);
  if (!failed.success) return;
  const event = failed.data.data.event.data.stripeEvent;
  const session = checkoutFailureSession(event);
  if (!session || (await hasCheckoutReceipt("announcement", session))) return;
  // Reconciliation may commit immediately before the worker loses its response.
  // No announcement receipt exists yet, but the buyer can already play lessons.
  const paid = z
    .object({
      data: z.object({
        object: z.object({
          metadata: z.object({ userId: z.string().min(1) }),
          customer: z.string().min(1),
          subscription: z.string().min(1),
        }),
      }),
    })
    .safeParse(event);
  if (paid.success) {
    const { metadata, customer, subscription } = paid.data.data.object;
    if (await hasCheckoutSeatForCustomer(metadata.userId, customer, subscription)) return;
  }
  await reportCheckoutFailure(event, "retries-exhausted");
}

export const stripeSubscriptionCheckoutSessionComplete = inngest.createFunction(
  {
    id: "stripe-subscription-checkout-session-completed",
    name: "Stripe Subscription Checkout Session Completed",
    idempotency: "event.data.stripeEvent.data.object.id",
    onFailure: alertOnCheckoutRetriesExhausted,
  },
  {
    event: membershipTopic(STRIPE_CHECKOUT_SESSION_COMPLETED_EVENT),
    if: "event.data.stripeEvent.data.object.mode == 'subscription'",
  },
  async ({ event, step, runId }) => runCheckoutCreation(event.data.stripeEvent, step, runId),
);

/** The Inngest steps the announcement uses. Within one run a retry replays the
 * finished steps and re-runs only the one that failed.
 */
export type CheckoutAnnounceSteps = {
  readonly run: StepRun;
  /** The "announce new subscription" event step, deduplicated per session. */
  readonly sendAnnouncement: (announcement: {
    readonly sessionId: string;
    readonly subscriptionId: string;
    readonly userId: string;
  }) => Promise<unknown>;
};

const announceClaim = z.union([z.boolean(), z.literal("missing-seat")]);
const welcomeOutcome = z.enum(["sent", "skipped"]);

/**
 * Announce a verified checkout once per session, then, for a native signup,
 * send its welcome as its own step. The announcement receipt is recorded
 * before the welcome, so a run interrupted after the receipt retries only
 * the welcome, and a later run for the same session announces nothing.
 */
export function checkoutAnnouncer(
  steps: CheckoutAnnounceSteps,
  runId: string,
  welcome: typeof welcomeAnnouncedSignup = welcomeAnnouncedSignup,
): CheckoutCompletedDeps["announce"] {
  return async (sessionId, rows, stripeSubscriptionId) => {
    const first = announceClaim.parse(
      await steps.run("claim checkout announcement", async () => {
        // A replay after cancellation or a later seat change is not a new sale.
        if (await hasCheckoutReceipt("announcement", sessionId)) return false;
        if (!(await hasCheckoutSeat(rows.userId, rows.subscriptionId, stripeSubscriptionId)))
          return "missing-seat" as const;
        if (
          rows.team &&
          !(await teamCheckoutReady(rows.userId, rows.subscriptionId, stripeSubscriptionId))
        )
          return "missing-seat" as const;
        const claim = await claimCheckoutReceipt(
          "activation",
          sessionId,
          checkoutReceiptId("activation", runId),
        );
        // A different run still holds the claim. Retry this step at expiry
        // so it checks both the sent receipt and the buyer's current seat.
        if (typeof claim === "object")
          throw new RetryAfterError("Checkout announcement pending", new Date(claim.retryAt));
        if (!claim) return false;
        reportSubscriptionReceipt("checkout-seat-verified", {
          reference: checkoutSupportReference(sessionId),
        });
        return true;
      }),
    );
    if (first === "missing-seat") return first;
    if (!first) return "already-announced";
    await steps.sendAnnouncement({
      sessionId,
      subscriptionId: rows.subscriptionId,
      userId: rows.userId,
    });
    await steps.run("record checkout announcement", () =>
      claimCheckoutReceipt("announcement", sessionId, "sent"),
    );
    // Once per session: a replayed webhook finds the announcement receipt
    // above and never reaches this step again.
    await welcome(rows, async (name, work) =>
      welcomeOutcome.parse(
        await steps.run(name, async () => {
          const sent = await work();
          if (rows.team && sent === "skipped") throw new Error("Paid team welcome unavailable");
          return sent;
        }),
      ),
    );
    return "announced";
  };
}

export async function runCheckoutCreation(
  stripeEventInput: unknown,
  step: Pick<GetStepTools<typeof inngest>, "run" | "sendEvent" | "waitForEvent">,
  runId: string,
) {
  const stripeProvider = getMembershipStripeProvider();
  const requireProvider = () => {
    if (!stripeProvider) throw new Error("Stripe is not configured.");
    return stripeProvider;
  };
  return handleCheckoutSessionCompleted(stripeEventInput, (name, work) => step.run(name, work), {
    writesAllowed: membershipDeliveryAllowed,
    routeEvent: (input) => decideEventOwnership(input),
    recordTeamHold: (sessionId) =>
      recordHeldTeamOrder(sessionId, {
        db: getMembershipDatabase,
        readSession: (id) => retrieveTeamCheckoutSession(requireProvider(), id),
        now: () => new Date(),
      }),
    createRows: async (session, snapshot) => {
      const provider = requireProvider();
      if (session.metadata?.["egghead_team_evidence"]) {
        if (session.metadata["egghead_team_evidence"] === "invalid") holdTeam();
        const expanded = await retrieveTeamCheckoutSession(provider, session.id);
        const order = z
          .object({ invoice: z.string().min(1) })
          .passthrough()
          .safeParse(expanded);
        if (!order.success) holdTeam();
        const invoice = await provider.options.paymentsAdapter.getInvoice(order.data.invoice);
        return fulfillTeamCheckout(session, snapshot, { ...order.data, invoice });
      }
      const expanded = await provider.options.paymentsAdapter.getCheckoutSession(session.id);
      // A native signup guest has no user yet; its strict branch creates one.
      if (!isNativeSignupCheckout(expanded))
        return fulfillMembershipCheckout(session, snapshot, expanded);
      const rows = await fulfillNativeSignupCheckout(session, snapshot, expanded);
      return { ...rows, returnTo: paidReturn(expanded) };
    },
    announce: checkoutAnnouncer(
      {
        run: (name, work) => step.run(name, work),
        sendAnnouncement: ({ sessionId, subscriptionId, userId }) =>
          step.sendEvent("announce new subscription", {
            id: membershipTopic(checkoutReceiptId("announcement", sessionId)),
            name: membershipTopic(NEW_SUBSCRIPTION_CREATED_EVENT),
            data: { subscriptionId, checkoutSessionId: sessionId },
            user: { id: userId },
          }),
      },
      runId,
    ),
    loadSnapshot: (stripeSubscriptionId, snapshotEvent) =>
      loadStripeSubscriptionSnapshot(requireProvider(), stripeSubscriptionId, snapshotEvent),
    reconcile: defaultSubscriptionBillingDeps.reconcile,
    waitForDeletedCustomer: (stripeCustomerId, attempt) =>
      waitForDeletionRecord(step, stripeCustomerId, attempt),
  });
}

export const stripeCustomerSubscriptionUpdated = inngest.createFunction(
  {
    id: "egghead-stripe-customer-subscription-updated",
    name: "Egghead Stripe Customer Subscription Updated",
    idempotency: "event.data.stripeEvent.id",
    onFailure: alertOnRetriesExhausted,
    concurrency: {
      limit: 1,
      key: "event.data.stripeEvent.data.object.id",
    },
  },
  [
    { event: membershipTopic(STRIPE_CUSTOMER_SUBSCRIPTION_UPDATED_EVENT) },
    { event: membershipTopic(SUBSCRIPTION_DELETED_EVENT) },
    { event: membershipTopic(BILLING_SIGNAL_EVENT) },
  ],
  async ({ event, step }) =>
    handleSubscriptionBillingEvent(
      event,
      (name, work) => step.run(name, work),
      undefined,
      (stripeCustomerId, attempt) => waitForDeletionRecord(step, stripeCustomerId, attempt),
      (attempt) => step.sleep(`wait for handed-over row ${attempt}`, HANDED_OVER_ROW_WAIT_MS),
    ),
);
