import { membershipTopic, publishMembershipEvent } from "./membership-events";
import { z } from "zod";
import type { PaymentsProviderConfig } from "@coursebuilder/core/types";
import { productionWriterRequested } from "./production";
import { getStripeProvider } from "../coursebuilder/stripe-provider";
import { inngest } from "../inngest/client";
import {
  BILLING_SIGNAL_EVENT,
  type BillingSignalPayload,
  DELETED_CUSTOMER_RECORDED_EVENT,
  type DeletedCustomerRecordedPayload,
  OLD_PLAN_RECEIPT_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
  customerDeletedEventSchema,
  subscriptionDeletedEventSchema,
} from "./webhook-contract";
import {
  reportSubscriptionAlert,
  reportSubscriptionReceipt,
  reportSubscriptionSkip,
  safeErrorSummary,
} from "./alerts";
import {
  isBillingSignal,
  resolveBillingSignal,
  type BillingSignalStripe,
  type ResolvedBillingSignal,
} from "./billing-signals";
import { recordDeletedCustomer } from "./deleted-customers";
import { DISPUTE_CANCEL_SIGNAL } from "./dispute-cancel";
import { decideEventOwnership, type RoutedEvent } from "./ownership-seam";
import { oldPlanReceiptSender, RECEIPT_SIGNAL } from "./receipt/old-plans";
import { membershipWritesAllowed } from "./write-policy";
import { loadTenantStripeSubscription, deletedCustomerBelongsToEgghead } from "./stripe-billing";
import { SubscriptionDataError, subscriptionTransportFailure } from "./alerts";
import { reportCheckoutFailure } from "./checkout-receipts";
import { hasEggheadCustomerRecord } from "./customer-records";

function objectField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

/** Recognized workshop/non-subscription payloads never enter tenant parsing. */
export function knownWorkshopEvent(event: unknown) {
  const object = objectField(objectField(event, "data"), "object");
  const type = objectField(event, "type");
  if (typeof type !== "string") return false;
  if (
    (type.startsWith("checkout.") || type.startsWith("charge.") || type.startsWith("invoice.")) &&
    typeof objectField(objectField(object, "metadata"), "workshopId") === "string"
  )
    return true;
  if (
    type.startsWith("checkout.session.") &&
    ["payment", "setup"].includes(String(objectField(object, "mode")))
  )
    return true;
  if (type.startsWith("charge.") && objectField(object, "invoice") === null) return true;
  return (
    type.startsWith("invoice.") &&
    objectField(object, "subscription") === null &&
    !objectField(objectField(objectField(object, "parent"), "subscription_details"), "subscription")
  );
}

export async function subscriptionFailureResponse(
  error: unknown,
  event: unknown,
  source: string,
): Promise<Response> {
  const result = subscriptionTransportFailure(error);
  reportSubscriptionAlert(
    result.retry ? "transient-subscription-failure" : "permanent-subscription-failure",
    { source, reason: result.reason },
  );
  if (result.retry) return Response.json({ received: false }, { status: 503 });
  try {
    await reportCheckoutFailure(event, result.reason);
  } catch (receiptError) {
    if (subscriptionTransportFailure(receiptError).retry)
      return Response.json({ received: false }, { status: 503 });
    reportSubscriptionAlert("checkout-alarm-record-failed", {
      reason: subscriptionTransportFailure(receiptError).reason,
    });
  }
  return Response.json({ received: true, skipped: result.reason });
}

/**
 * Find Stripe signature verification by shape, not by class identity: a Next
 * bundle can hold two copies of `@coursebuilder/commerce`, and an `instanceof`
 * check across copies fails silently and would drop the deletion seam.
 */
export function stripeWebhookVerifier(adapter: unknown) {
  const secret = objectField(adapter, "webhookSecret");
  const webhooks = objectField(objectField(adapter, "stripe"), "webhooks");
  const constructEvent = objectField(webhooks, "constructEvent");
  if (typeof secret !== "string" || !secret || typeof constructEvent !== "function") return null;
  return {
    verify(body: string, signature: string): unknown {
      const event: unknown = Reflect.apply(constructEvent, webhooks, [body, signature, secret]);
      return event;
    },
  };
}

/**
 * Route a dunning, refund or dispute event at receipt and publish it only when CB
 * owns it (ADR-0001 §14 L4). Two exceptions for a plan Rails still bills: its receipt,
 * and a dispute whose money is withdrawn. A CB-owned event for a charge or invoice with no
 * subscription gets an unmatched receipt for support (§12). Receipts carry Stripe
 * ids only. Stripe reads and routing throw, so the route answers non-2xx.
 */
export async function dispatchBillingSignal(
  verified: unknown,
  boundary: {
    resolve(verified: unknown): Promise<ResolvedBillingSignal>;
    route(signal: ResolvedBillingSignal): Promise<RoutedEvent>;
    publish(event: {
      name: typeof BILLING_SIGNAL_EVENT | typeof OLD_PLAN_RECEIPT_EVENT;
      data: BillingSignalPayload;
    }): Promise<unknown>;
  },
) {
  const signal = await boundary.resolve(verified);
  const routing = await boundary.route(signal);
  const receipt = {
    source: "stripe-webhook",
    stripeEventId: signal.eventId,
    signal: signal.type,
    stripeObjectId: signal.objectId,
    stripeCustomerId: signal.stripeCustomerId,
    stripeSubscriptionId: signal.stripeSubscriptionId,
  };
  if (routing.stamp.owner !== "cb") {
    // The plan ends wherever it's billed. Rails ends it too, for as long as it's running.
    if (signal.type === DISPUTE_CANCEL_SIGNAL && signal.stripeSubscriptionId !== null) {
      reportSubscriptionReceipt("billing-signal-receipt", {
        ...receipt,
        owner: routing.stamp.owner,
      });
      await boundary.publish({
        name: BILLING_SIGNAL_EVENT,
        data: signalPayload(signal, signal.stripeSubscriptionId, routing),
      });
      return "old-plan-dispute" as const;
    }
    if (signal.type === DISPUTE_CANCEL_SIGNAL) {
      // It wasn't for a plan, so there is none to end. The line is for support: many of
      // these are payments to our other sites.
      reportSubscriptionReceipt("unmatched-refund-or-dispute", {
        ...receipt,
        owner: routing.stamp.owner,
      });
      return "unmatched" as const;
    }
    reportSubscriptionSkip("not-owner", { ...receipt, owner: routing.stamp.owner });
    // Of the rest only the receipt can be ours. Everything else stays with Rails.
    if (signal.type !== RECEIPT_SIGNAL || signal.stripeSubscriptionId === null)
      return "not-owner" as const;
    const sender = oldPlanReceiptSender(signal.created);
    if (sender === "unreadable") reportSubscriptionAlert("receipt-old-plans-from-invalid", receipt);
    if (sender !== "web") return "not-owner" as const;
    await boundary.publish({
      name: OLD_PLAN_RECEIPT_EVENT,
      data: signalPayload(signal, signal.stripeSubscriptionId, routing),
    });
    return "old-plan-receipt" as const;
  }
  if (signal.stripeSubscriptionId === null) {
    reportSubscriptionAlert(
      signal.type === "invoice.payment_failed"
        ? "unmatched-payment-failure"
        : "unmatched-refund-or-dispute",
      receipt,
    );
    return "unmatched" as const;
  }
  if (signal.type !== "invoice.payment_failed")
    reportSubscriptionReceipt("billing-signal-receipt", receipt);
  await boundary.publish({
    name: BILLING_SIGNAL_EVENT,
    data: signalPayload(signal, signal.stripeSubscriptionId, routing),
  });
  return "dispatched" as const;
}

function signalPayload(
  signal: ResolvedBillingSignal,
  stripeSubscriptionId: string,
  routing: RoutedEvent,
): BillingSignalPayload {
  return {
    stripeEvent: {
      id: signal.eventId,
      created: signal.created,
      data: { object: { id: stripeSubscriptionId, customer: signal.stripeCustomerId } },
    },
    routing,
    signal: { type: signal.type, objectId: signal.objectId },
  };
}

/** Before forwarding to CourseBuilder (which itself records events), classify the
 * subscription using fresh Stripe reads. No other property's subscription gets
 * an event row, checkout row, or native entitlement from this endpoint.
 */
export async function checkSubscriptionEventTenant(
  verified: unknown,
  boundary: {
    resolve: (event: unknown) => Promise<ResolvedBillingSignal>;
    load: (subscriptionId: string) => Promise<unknown>;
  },
) {
  const type = objectField(verified, "type");
  if (
    typeof type !== "string" ||
    (!type.startsWith("customer.subscription.") &&
      type !== "checkout.session.completed" &&
      !isBillingSignal(verified))
  )
    return "not-subscription" as const;
  if (knownWorkshopEvent(verified)) return "not-subscription" as const;
  const event = z
    .object({
      type: z.string(),
      data: z.object({ object: z.object({ id: z.string() }).passthrough() }),
    })
    .parse(verified);
  let subscriptionId: string | null = null;
  if (event.type.startsWith("customer.subscription.")) subscriptionId = event.data.object.id;
  else if (
    event.type === "checkout.session.completed" &&
    event.data.object["mode"] === "subscription"
  ) {
    if (event.data.object["subscription"] == null) return "missing-subscription" as const;
    const ref = z
      .union([z.string().min(1), z.object({ id: z.string().min(1) })])
      .parse(event.data.object["subscription"]);
    subscriptionId = typeof ref === "string" ? ref : ref.id;
  } else if (isBillingSignal(verified))
    subscriptionId = (await boundary.resolve(verified)).stripeSubscriptionId;
  if (subscriptionId === null) return "not-subscription" as const;
  try {
    await boundary.load(subscriptionId);
    return "egghead" as const;
  } catch (error) {
    if (error instanceof SubscriptionDataError && error.code === "not-egghead")
      return "not-egghead" as const;
    throw error;
  }
}

/** The configured Stripe client's invoice and charge readers, found by shape. */
function billingSignalStripe(stripe: unknown): BillingSignalStripe {
  const reader = (resource: string) => {
    const target = objectField(stripe, resource);
    const retrieve = objectField(target, "retrieve");
    return {
      retrieve: async (id: string): Promise<unknown> => {
        if (typeof retrieve !== "function") throw new Error("Stripe is not configured");
        const retrieved: unknown = await Reflect.apply(retrieve, target, [id]);
        return retrieved;
      },
    };
  };
  return { invoices: reader("invoices"), charges: reader("charges") };
}

function isCustomerDeletion(event: unknown) {
  const parsed = z.object({ type: z.string() }).safeParse(event);
  return parsed.success && parsed.data.type === "customer.deleted";
}

/**
 * ADR-0001 §14 L2: keep the marker a `customer.deleted` payload carries, so later
 * events for the deleted customer route by it. A failed write throws, and the
 * route answers non-2xx so Stripe delivers the event again.
 */
export async function recordCustomerDeletion(
  verified: unknown,
  record: (input: { stripeCustomerId: string; metadata: unknown }) => Promise<number>,
  announce?: (event: {
    name: typeof DELETED_CUSTOMER_RECORDED_EVENT;
    data: DeletedCustomerRecordedPayload;
  }) => Promise<unknown>,
) {
  const deletion = customerDeletedEventSchema.parse(verified);
  const stripeCustomerId = deletion.data.object.id;
  const marked = await record({
    stripeCustomerId,
    metadata: deletion.data.object.metadata ?? {},
  });
  // Wake runs waiting on this customer's record. The record is already durable
  // and they re-check hourly, so a failed send only delays them.
  if (announce && marked > 0)
    try {
      await announce({ name: DELETED_CUSTOMER_RECORDED_EVENT, data: { stripeCustomerId } });
    } catch (error) {
      reportSubscriptionAlert("deleted-customer-announce-failed", {
        stripeCustomerId,
        errorName: safeErrorSummary(error).name,
      });
    }
  return marked;
}

function isSubscriptionDeletion(event: unknown) {
  const parsed = z.object({ type: z.string() }).safeParse(event);
  return parsed.success && parsed.data.type === "customer.subscription.deleted";
}

type SubscriptionDeletion = ReturnType<typeof subscriptionDeletedEventSchema.parse>;

export function deletionCustomerId(deletion: SubscriptionDeletion) {
  const customer = deletion.data.object.customer;
  return typeof customer === "string" ? customer : (customer?.id ?? null);
}

/**
 * Verify, route at receipt (ADR-0001 §3), then publish only what CB owns. The
 * routing decision travels in the payload, so the function never decides again.
 * A marker read failure throws, so the route answers non-2xx and Stripe retries.
 */
export async function dispatchSubscriptionDeletion(
  rawBody: string,
  signature: string,
  boundary: {
    verify(body: string, signature: string): unknown;
    route(deletion: SubscriptionDeletion): Promise<RoutedEvent>;
    publish(event: {
      name: typeof SUBSCRIPTION_DELETED_EVENT;
      data: { stripeEvent: SubscriptionDeletion; routing: RoutedEvent };
    }): Promise<unknown>;
  },
) {
  const verified = boundary.verify(rawBody, signature);
  if (!isSubscriptionDeletion(verified)) return "ignored" as const;
  const deletion = subscriptionDeletedEventSchema.parse(verified);
  const routing = await boundary.route(deletion);
  if (routing.stamp.owner !== "cb") {
    reportSubscriptionSkip("not-owner", {
      source: "stripe-webhook",
      stripeEventId: deletion.id,
      owner: routing.stamp.owner,
    });
    return "not-owner" as const;
  }
  await boundary.publish({
    name: SUBSCRIPTION_DELETED_EVENT,
    data: { stripeEvent: deletion, routing },
  });
  return "dispatched" as const;
}

/** CourseBuilder's own webhook handler, which verifies and processes the event again. */
export type ForwardToCourseBuilder = () => Promise<Response>;

/**
 * Forward first, then run the seam's work. CourseBuilder's handler acts on these
 * events itself (it records every event, marks a fully refunded purchase Refunded
 * and a disputed one Disputed, workshops included), so it must see every one,
 * whatever the seam decides. A CourseBuilder failure is returned as is, so Stripe
 * retries; a seam failure after a good forward answers 503, so Stripe retries and
 * CourseBuilder's idempotent status update runs again.
 */
async function forwardThen(
  forward: ForwardToCourseBuilder,
  seamWork: () => Promise<Response | null>,
) {
  const forwarded = await forward();
  if (!forwarded.ok) return forwarded;
  return (await seamWork()) ?? forwarded;
}

export async function handleSubscriptionDeletion(
  request: Request,
  forward: ForwardToCourseBuilder,
): Promise<Response | null> {
  if (new URL(request.url).pathname.replace(/\/+$/, "") !== "/api/coursebuilder/webhook/stripe")
    return null;
  // Every other Stripe event still belongs to the CourseBuilder handler, so this
  // seam must not fail them: missing config, a missing signature or one this
  // secret cannot verify all fall through, and CourseBuilder verifies again.
  // The dedicated subscription endpoint has its own key. The generic
  // checkout route never acquires its write authority.
  if (productionWriterRequested()) return null;
  const provider = getStripeProvider();
  const verifier = stripeWebhookVerifier(provider?.options.paymentsAdapter);
  if (!verifier) return null;
  const signature = request.headers.get("stripe-signature");
  if (!signature) return null;
  const rawBody = await request.clone().text();
  let verified;
  try {
    verified = verifier.verify(rawBody, signature);
  } catch {
    return null;
  }
  return handleVerifiedSubscription({ verified, rawBody, signature, provider, forward });
}

/** Both Stripe transports use the same tenant checks and ownership decisions.
 * The caller has verified the original request with its own endpoint secret.
 */
export async function handleVerifiedSubscription({
  verified,
  rawBody,
  signature,
  provider,
  forward,
}: {
  verified: unknown;
  rawBody: string;
  signature: string;
  provider: PaymentsProviderConfig | null;
  forward: ForwardToCourseBuilder;
}) {
  const stripeEventId = z.object({ id: z.string() }).safeParse(verified).data?.id;
  let resolvedSignal: ResolvedBillingSignal | undefined;
  // The runtime block still wins; never allocate tenant clients for blocked membership writes.
  if (membershipWritesAllowed()) {
    if (!provider) return Response.json({ received: false }, { status: 503 });
    try {
      if (knownWorkshopEvent(verified)) return null;
      if (isBillingSignal(verified)) {
        resolvedSignal = await resolveBillingSignal(
          verified,
          billingSignalStripe(objectField(provider.options.paymentsAdapter, "stripe")),
        );
        // An unresolved dispute still goes through ownership after forwarding.
        // Only a CourseBuilder-owned customer gets the unmatched support receipt.
      }
      if (isCustomerDeletion(verified)) {
        const deletion = customerDeletedEventSchema.parse(verified).data.object;
        if (
          !(await hasEggheadCustomerRecord(deletion.id)) &&
          !(await deletedCustomerBelongsToEgghead(provider, deletion.id, deletion.metadata ?? {}))
        )
          return Response.json({ received: true, skipped: "not-egghead" });
      }
      const tenant = await checkSubscriptionEventTenant(verified, {
        resolve: async (event) =>
          resolvedSignal ??
          resolveBillingSignal(
            event,
            billingSignalStripe(objectField(provider.options.paymentsAdapter, "stripe")),
          ),
        load: (id) => loadTenantStripeSubscription(provider, id),
      });
      if (tenant === "not-egghead" || tenant === "missing-subscription") {
        if (tenant === "missing-subscription") await reportCheckoutFailure(verified, tenant);
        return Response.json({ received: true, skipped: tenant });
      }
    } catch (error) {
      return subscriptionFailureResponse(error, verified, "tenant");
    }
  }
  if (isCustomerDeletion(verified))
    return forwardThen(forward, async () => {
      // Recording the marker is a membership write. Where writes are blocked, CB
      // owns no customer yet (the cutover guard refuses flips to CB until the
      // block lifts), so there is nothing to keep.
      if (!membershipWritesAllowed()) {
        reportSubscriptionSkip("writes-blocked", { source: "stripe-webhook", stripeEventId });
        return null;
      }
      try {
        await recordCustomerDeletion(verified, recordDeletedCustomer, (event) =>
          publishMembershipEvent(() =>
            inngest.send({
              ...event,
              name: membershipTopic(event.name),
              ...(stripeEventId ? { id: membershipTopic(stripeEventId) } : {}),
            }),
          ),
        );
        return null;
      } catch (error) {
        reportSubscriptionAlert("customer-deletion-record-failed", {
          stripeEventId,
          errorName: safeErrorSummary(error).name,
          errorCode: safeErrorSummary(error).code,
        });
        return subscriptionFailureResponse(error, verified, "customer-deletion");
      }
    });
  if (isBillingSignal(verified))
    return forwardThen(forward, async () => {
      // Where writes are blocked the seam does nothing; CourseBuilder still has it.
      if (!membershipWritesAllowed()) {
        reportSubscriptionSkip("writes-blocked", { source: "stripe-webhook", stripeEventId });
        return null;
      }
      const stripe = objectField(provider?.options.paymentsAdapter, "stripe");
      try {
        await dispatchBillingSignal(verified, {
          resolve: async (event) =>
            resolvedSignal ?? resolveBillingSignal(event, billingSignalStripe(stripe)),
          route: (signal) =>
            decideEventOwnership({
              eventId: signal.eventId,
              eventCreated: signal.created,
              stripeCustomerId: signal.stripeCustomerId,
            }),
          publish: (event) =>
            publishMembershipEvent(() =>
              inngest.send({
                ...event,
                name: membershipTopic(event.name),
                ...(stripeEventId ? { id: membershipTopic(stripeEventId) } : {}),
              }),
            ),
        });
        return null;
      } catch (error) {
        reportSubscriptionAlert("billing-signal-dispatch-failed", {
          stripeEventId,
          errorName: safeErrorSummary(error).name,
          errorCode: safeErrorSummary(error).code,
        });
        return subscriptionFailureResponse(error, verified, "billing-signal");
      }
    });
  if (!isSubscriptionDeletion(verified)) return null;
  // A disabled generic receiver does not own subscription cancellations.
  if (!membershipWritesAllowed()) {
    reportSubscriptionSkip("writes-blocked", {
      source: "stripe-webhook",
      stripeEventId: z.object({ id: z.string() }).safeParse(verified).data?.id,
    });
    return Response.json({ received: true, skipped: "writes-blocked" });
  }
  // The published CourseBuilder transport only logs deletions. Other events still
  // use its handler; only verified deletions enter this app-owned subscription seam.
  let outcome;
  try {
    outcome = await dispatchSubscriptionDeletion(rawBody, signature, {
      verify: () => verified,
      route: (deletion) =>
        decideEventOwnership({
          eventId: deletion.id,
          eventCreated: deletion.created,
          stripeCustomerId: deletionCustomerId(deletion),
        }),
      publish: (event) =>
        publishMembershipEvent(() =>
          inngest.send({
            ...event,
            name: membershipTopic(event.name),
            ...(stripeEventId ? { id: membershipTopic(stripeEventId) } : {}),
          }),
        ),
    });
  } catch (error) {
    // The marker read or the publish failed. Never act by default (ADR §3): answer
    // non-2xx so Stripe delivers the event again.
    reportSubscriptionAlert("deletion-dispatch-failed", {
      stripeEventId: z.object({ id: z.string() }).safeParse(verified).data?.id,
      errorName: safeErrorSummary(error).name,
      errorCode: safeErrorSummary(error).code,
    });
    return subscriptionFailureResponse(error, verified, "ownership");
  }
  if (outcome === "not-owner") return Response.json({ received: true, skipped: "not-owner" });
  return outcome === "dispatched" ? Response.json({ received: true }) : null;
}
