import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  alertOnCheckoutRetriesExhausted,
  handleCheckoutSessionCompleted,
  runCheckoutCreation,
  type CheckoutCompletedDeps,
} from "../apps/web/src/inngest/stripe-subscription";
import {
  alertOnRetriesExhausted,
  HELD_QUIET_MS,
  handleSubscriptionBillingEvent,
  HANDED_OVER_ROW_WAIT_MS,
  MAX_HANDED_OVER_ROW_WAITS,
  type StepRun,
  type SubscriptionBillingDeps,
} from "../apps/web/src/inngest/subscription-billing";
import {
  createLiveCustomerOwnership,
  type CustomerMarkerRead,
  type RoutedEvent,
} from "../apps/web/src/subscriptions/ownership-seam";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import { teamCheckoutMetadata } from "@egghead/core/membership-offer";
import { quoteTeam, teamOrderKey } from "@egghead/core/team-offer";
import {
  reconcileBilling,
  type SubscriptionSnapshot,
  type SubscriptionState,
} from "../apps/web/src/subscriptions/lifecycle";
import { normalizeStripeBillingSnapshot } from "../apps/web/src/subscriptions/stripe-billing";
import {
  BILLING_SIGNAL_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
} from "../apps/web/src/subscriptions/webhook-contract";

import { reportCheckoutFailure } from "../apps/web/src/subscriptions/checkout-receipts";
import {
  FixedMessageError,
  SUBSCRIPTION_DATA_ERROR_CODES,
  SubscriptionDataError,
} from "../apps/web/src/subscriptions/alerts";

process.env["EGGHEAD_RUNTIME"] = "local";
const UPDATED = "stripe/customer-subscription-updated";
const stripeSubscription = (status: string) => ({
  id: "sub_synthetic",
  status,
  customer: "cus_synthetic",
  items: { data: [{ current_period_end: 6000, quantity: 1 }] },
});
const routed = (owner: "rails" | "cb", eventCreated: number): RoutedEvent => ({
  stamp: {
    eventId: "evt_synthetic",
    owner,
    basis: "customer_timeline",
    markerGeneration: 1,
    decidedAt: 1,
  },
  eventCreated,
  stripeCustomerId: "cus_synthetic",
});

function harness(overrides: Partial<SubscriptionBillingDeps> = {}, owner: "rails" | "cb" = "cb") {
  const steps: string[] = [];
  const routes: Array<{ eventCreated?: number; stripeCustomerId: string | null }> = [];
  const loads: Array<{ id: string; kind: string; createdAt?: number }> = [];
  const reconciled: Array<{
    kind: string;
    status: string;
    owner: string;
    customer: string | null;
  }> = [];
  // A mocked step: runs the work once and round-trips its output through JSON,
  // as Inngest memoization does.
  const run: StepRun = async (name, work) => {
    steps.push(name);
    return JSON.parse(JSON.stringify(await work()));
  };
  const deps: SubscriptionBillingDeps = {
    now: () => 100_000,
    writesAllowed: () => true,
    routeEvent: async (input) => {
      routes.push({
        ...(input.eventCreated === undefined ? {} : { eventCreated: input.eventCreated }),
        stripeCustomerId: input.stripeCustomerId,
      });
      // The default reads the creation time from Stripe when the payload omits it.
      return routed(owner, input.eventCreated ?? 777);
    },
    loadSnapshot: async (stripeSubscriptionId, event) => {
      loads.push(event);
      assert.equal(stripeSubscriptionId, "sub_synthetic");
      return {
        ...normalizeStripeBillingSnapshot(
          stripeSubscription(event.kind === "subscription_deleted" ? "canceled" : "active"),
          { ...event, createdAt: event.createdAt ?? 50, observedAt: 1000 },
        ),
        checkoutCreatedAt: 100,
      };
    },
    reconcile: async (snapshot, ownership) => {
      reconciled.push({
        kind: snapshot.event.kind,
        status: snapshot.status,
        owner: ownership.owner,
        customer: ownership.stripeCustomerId,
      });
      return { status: "applied", subscriptionId: "local-subscription", assignedSeats: 1 };
    },
    // An unknown customer: CB does not own it now.
    ownsCustomerNow: async () => false,
    // Only a CB-owned `charge.dispute.funds_withdrawn` may cancel.
    cancelDisputedSubscription: async () => {
      throw new Error("No dispute cancel expected");
    },
    planDisputeCancel: async () => {
      throw new Error("No dispute cancel expected");
    },
    ...overrides,
  };
  return { run, deps, steps, routes, loads, reconciled };
}

const updated = (created?: number) => ({
  name: UPDATED,
  data: {
    stripeEvent: {
      id: "evt_synthetic",
      ...(created === undefined ? {} : { created }),
      data: { object: { id: "sub_synthetic", customer: "cus_synthetic" } },
    },
  },
});
const deletion = (owner: "rails" | "cb" = "cb") => ({
  name: SUBSCRIPTION_DELETED_EVENT,
  data: {
    stripeEvent: { id: "evt_synthetic", created: 1234, data: { object: { id: "sub_synthetic" } } },
    routing: routed(owner, 1234),
  },
});

await test("a final cancellation uses the routing and creation time it carries", async () => {
  const h = harness();
  const result = await handleSubscriptionBillingEvent(deletion(), h.run, h.deps);
  assert.equal(result?.status, "applied");
  assert.deepEqual(h.routes, [], "routed at receipt, never again");
  assert.deepEqual(h.loads, [
    { id: "evt_synthetic", kind: "subscription_deleted", createdAt: 1234 },
  ]);
  assert.deepEqual(h.reconciled, [
    { kind: "subscription_deleted", status: "canceled", owner: "cb", customer: "cus_synthetic" },
  ]);
  assert.deepEqual(h.steps, ["load current subscription billing", "reconcile subscription"]);
});

await test("an update is routed once in a memoized step, and its routed time feeds the snapshot", async () => {
  const h = harness();
  await handleSubscriptionBillingEvent(updated(), h.run, h.deps);
  assert.deepEqual(h.routes, [{ stripeCustomerId: "cus_synthetic" }]);
  assert.deepEqual(h.steps, [
    "route event ownership",
    "load current subscription billing",
    "reconcile subscription",
  ]);
  assert.deepEqual(h.loads, [{ id: "evt_synthetic", kind: "subscription_update", createdAt: 777 }]);
  assert.equal(h.reconciled[0]?.kind, "subscription_update");
});

await test("events the marker gives to Rails are acknowledged before any billing read", async () => {
  const h = harness({}, "rails");
  assert.deepEqual(await handleSubscriptionBillingEvent(updated(5), h.run, h.deps), {
    status: "not-owner",
    owner: "rails",
  });
  assert.deepEqual(await handleSubscriptionBillingEvent(deletion("rails"), h.run, h.deps), {
    status: "not-owner",
    owner: "rails",
  });
  assert.deepEqual(h.loads, []);
  assert.deepEqual(h.reconciled, []);
});

await test("blocked writes are acknowledged before any Stripe read or step", async () => {
  const h = harness({ writesAllowed: () => false });
  const results = await Promise.all(
    [updated(1), deletion()].map((event) => handleSubscriptionBillingEvent(event, h.run, h.deps)),
  );
  assert.deepEqual(results, [
    { status: "skipped", reason: "writes-blocked" },
    { status: "skipped", reason: "writes-blocked" },
  ]);
  assert.deepEqual(h.steps, []);
  assert.deepEqual(h.routes, []);
});

await test("a multi-item subscription is acknowledged with an alert instead of retried", async () => {
  const h = harness({
    loadSnapshot: async (_id, loadEvent) =>
      normalizeStripeBillingSnapshot(
        {
          ...stripeSubscription("active"),
          items: { data: [{ quantity: 1 }, { quantity: 2 }] },
        },
        { ...loadEvent, createdAt: 1, observedAt: 1 },
      ),
  });
  assert.deepEqual(await handleSubscriptionBillingEvent(updated(), h.run, h.deps), {
    status: "skipped",
    reason: "unsupported-stripe-shape",
  });
  assert.deepEqual(h.reconciled, []);
});

await test("store data errors are acknowledged; only an owned missing row retries", async () => {
  const corrupt = harness({
    reconcile: async () => {
      throw new SubscriptionDataError("unsupported-stripe-shape", "synthetic");
    },
  });
  assert.deepEqual(await handleSubscriptionBillingEvent(updated(), corrupt.run, corrupt.deps), {
    status: "skipped",
    reason: "unsupported-stripe-shape",
  });
  const early = harness({ reconcile: async () => ({ status: "not-ready" }) });
  await assert.rejects(
    handleSubscriptionBillingEvent(updated(), early.run, early.deps),
    (error: unknown) => error instanceof Error && error.name === "SubscriptionNotReadyError",
  );
});

await test("when retries run out, the failure handler logs an alert line", () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => {
    lines.push(String(line));
  };
  try {
    const failed = (name: string) => ({
      error: { name, message: "Local subscription is not ready for reconciliation" },
      event: {
        name: "inngest/function.failed",
        data: { event: { name: UPDATED, data: { stripeEvent: { id: "evt_synthetic" } } } },
      },
    });
    alertOnRetriesExhausted(failed("SubscriptionNotReadyError"));
    alertOnRetriesExhausted({
      error: { name: "Error", message: "boom" },
      event: failed("x").event,
    });
  } finally {
    console.error = original;
  }
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? "", /alert=not-ready-retries-exhausted/);
  assert.match(lines[0] ?? "", /evt_synthetic/);
  assert.match(lines[1] ?? "", /alert=retries-exhausted/);
  assert.equal(lines.join("").includes("boom"), false, "no error message is logged");
});

await test("retries-exhausted logs FixedMessageError messages directly and across Inngest serialization, never plain Error text", () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => {
    lines.push(String(line));
  };
  const baseEvent = {
    name: "inngest/function.failed",
    data: {
      event: {
        name: BILLING_SIGNAL_EVENT,
        data: { stripeEvent: { id: "evt_receipt_canary" } },
      },
    },
  };
  try {
    // 1. Direct instanceof FixedMessageError
    alertOnRetriesExhausted({
      error: new FixedMessageError("Receipt suppression lookup unavailable"),
      event: baseEvent,
    });
    // 2. Inngest-deserialized plain Error + event.data.error payload shape
    alertOnRetriesExhausted({
      error: new Error("Receipt suppression lookup unavailable"),
      event: {
        ...baseEvent,
        data: {
          ...baseEvent.data,
          error: { name: "Error", message: "Receipt suppression lookup unavailable" },
        },
      },
    });
    // 3. Plain Error with customer email must NEVER log message
    alertOnRetriesExhausted({
      error: new Error("private owner@example.invalid"),
      event: {
        ...baseEvent,
        data: {
          ...baseEvent.data,
          error: { name: "Error", message: "private owner@example.invalid" },
        },
      },
    });
    // 4. Spoofed FixedMessageError name with arbitrary text must NEVER log message
    alertOnRetriesExhausted({
      error: { name: "FixedMessageError", message: "private owner@example.invalid" },
      event: {
        ...baseEvent,
        data: {
          ...baseEvent.data,
          error: { name: "FixedMessageError", message: "private owner@example.invalid" },
        },
      },
    });
  } finally {
    console.error = original;
  }
  assert.equal(lines.length, 4);
  assert.equal(
    lines[0],
    `[egghead-subscriptions] alert=retries-exhausted ${JSON.stringify({
      function: BILLING_SIGNAL_EVENT,
      stripeEventId: "evt_receipt_canary",
      error: "FixedMessageError",
      message: "Receipt suppression lookup unavailable",
    })}`,
  );
  assert.equal(
    lines[1],
    `[egghead-subscriptions] alert=retries-exhausted ${JSON.stringify({
      function: BILLING_SIGNAL_EVENT,
      stripeEventId: "evt_receipt_canary",
      error: "Error",
      message: "Receipt suppression lookup unavailable",
    })}`,
  );
  assert.equal(
    lines[2],
    `[egghead-subscriptions] alert=retries-exhausted ${JSON.stringify({
      function: BILLING_SIGNAL_EVENT,
      stripeEventId: "evt_receipt_canary",
      error: "Error",
    })}`,
  );
  assert.equal(
    lines[3],
    `[egghead-subscriptions] alert=retries-exhausted ${JSON.stringify({
      function: BILLING_SIGNAL_EVENT,
      stripeEventId: "evt_receipt_canary",
      error: "FixedMessageError",
    })}`,
  );
  assert.equal(lines.join("").includes("owner@example.invalid"), false);
  assert.equal(lines.join("").includes("private"), false);
});

// The live ownership read, against the real Stripe SDK objects the provider
// builds. Only the network methods are replaced, on the SDK's own resource
// prototypes, so the seam's lookup by shape and its `this` binding run for real.
process.env["DATABASE_URL"] = "mysql://root:root@127.0.0.1:3307/coursebuilder_test";
process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";
process.env["STRIPE_WEBHOOK_SECRET"] = "synthetic-webhook-secret";
process.env["NEXT_PUBLIC_APP_URL"] = "https://example.test";
const { getStripeProvider } = await import("../apps/web/src/coursebuilder/stripe-provider");
const { readStripeCustomerMarker } = await import("../apps/web/src/subscriptions/ownership-seam");
const { defaultSubscriptionBillingDeps } =
  await import("../apps/web/src/inngest/subscription-billing");
const { handleSubscriptionDeletion } = await import("../apps/web/src/subscriptions/webhook");

function liveStripe() {
  const adapter = getStripeProvider()?.options.paymentsAdapter;
  const stripe: unknown = adapter ? Reflect.get(adapter, "stripe") : undefined;
  assert.ok(typeof stripe === "object" && stripe !== null, "the provider builds a Stripe client");
  return stripe;
}

/** Replace one resource method on the SDK prototype; returns the calls and a restore. */
function stubResource(resource: string, method: string, reply: (id: string) => unknown) {
  const instance: unknown = Reflect.get(liveStripe(), resource);
  assert.ok(typeof instance === "object" && instance !== null);
  assert.equal(
    Object.hasOwn(instance, method),
    false,
    `${resource}.${method} lives on the SDK prototype`,
  );
  const prototype: unknown = Object.getPrototypeOf(instance);
  assert.ok(typeof prototype === "object" && prototype !== null);
  const original = Object.getOwnPropertyDescriptor(prototype, method);
  assert.equal(typeof original?.value, "function", `the SDK defines ${resource}.${method}`);
  const calls: Array<{ id: string; boundTo: string }> = [];
  Object.defineProperty(prototype, method, {
    configurable: true,
    writable: true,
    value: async function (this: unknown, id: string) {
      // The SDK's resources are bound to their client; a lost `this` would break them.
      calls.push({
        id,
        boundTo: this === instance || Object.getPrototypeOf(this) === prototype ? resource : "lost",
      });
      return reply(id);
    },
  });
  return {
    calls,
    restore: () => {
      if (original) Object.defineProperty(prototype, method, original);
    },
  };
}

await test("the live marker read calls the SDK's customers.retrieve and reads metadata or deletion", async () => {
  const stub = stubResource("customers", "retrieve", (id) =>
    id === "cus_gone"
      ? { id, object: "customer", deleted: true }
      : { id, object: "customer", metadata: { egghead_owner_timeline: "cb@0" } },
  );
  try {
    assert.deepEqual(await readStripeCustomerMarker("cus_live"), {
      deleted: false,
      metadata: { egghead_owner_timeline: "cb@0" },
    });
    assert.deepEqual(await readStripeCustomerMarker("cus_gone"), { deleted: true });
    assert.deepEqual(stub.calls, [
      { id: "cus_live", boundTo: "customers" },
      { id: "cus_gone", boundTo: "customers" },
    ]);
  } finally {
    stub.restore();
  }
});

await test("an update without a customer or creation time is routed from Stripe's own records", async () => {
  const customers = stubResource("customers", "retrieve", (id) => ({
    id,
    object: "customer",
    metadata: { egghead_owner_timeline: "rails@0;cb@1000" },
  }));
  const events = stubResource("events", "retrieve", (id) => ({
    id,
    object: "event",
    created: 1500,
  }));
  const subscriptions = stubResource("subscriptions", "retrieve", (id) => ({
    id,
    object: "subscription",
    status: "active",
    customer: "cus_from_subscription",
    items: { object: "list", data: [] },
  }));
  try {
    const routedLive = await defaultSubscriptionBillingDeps.routeEvent({
      eventId: "evt_live",
      stripeSubscriptionId: "sub_live",
      stripeCustomerId: null,
    });
    assert.equal(routedLive.stamp.owner, "cb", "created 1500 is after the flip at 1000");
    assert.equal(routedLive.eventCreated, 1500);
    assert.equal(routedLive.stripeCustomerId, "cus_from_subscription");
    assert.deepEqual(
      events.calls.map((call) => call.id),
      ["evt_live"],
    );
    assert.deepEqual(
      subscriptions.calls.map((call) => call.id),
      ["sub_live"],
    );
    assert.deepEqual(
      customers.calls.map((call) => call.id),
      ["cus_from_subscription"],
    );
  } finally {
    customers.restore();
    events.restore();
    subscriptions.restore();
  }
});

await test("a marker read failure at the deletion seam answers 503, so Stripe retries", async () => {
  const { StripePaymentAdapter } = await import("@coursebuilder/commerce/stripe-provider");
  const signer = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic-webhook-secret",
  });
  const body = JSON.stringify({
    id: "evt_marker_down",
    created: 100,
    type: "customer.subscription.deleted",
    data: { object: { id: "sub_live", customer: "cus_live" } },
  });
  const signature = signer.stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: "synthetic-webhook-secret",
  });
  const { EGGHEAD_STRIPE_CATALOGUE } = await import("@egghead/core/egghead-catalogue");
  const subscriptionStub = stubResource("subscriptions", "retrieve", (id) => ({
    id,
    customer: "cus_synthetic",
    items: {
      data: [{ price: { id: "price_synthetic", product: EGGHEAD_STRIPE_CATALOGUE.products[0] } }],
    },
  }));
  const stub = stubResource("customers", "retrieve", () => {
    throw Object.assign(new Error("connect ECONNRESET for someone@example.test"), {
      type: "StripeConnectionError",
    });
  });
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => {
    lines.push(String(line));
  };
  try {
    const response = await handleSubscriptionDeletion(
      new Request("https://example.test/api/coursebuilder/webhook/stripe", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body,
      }),
      async () => {
        throw new Error("a subscription deletion is not forwarded");
      },
    );
    assert.equal(response?.status, 503);
  } finally {
    console.error = original;
    stub.restore();
    subscriptionStub.restore();
  }
  assert.equal(stub.calls.length, 1);
  assert.match(lines.join("\n"), /alert=transient-subscription-failure/);
  assert.equal(lines.join("\n").includes("example.test"), false, "no message is logged");
});

await test("CourseBuilder's published update schema keeps the customer and drops the creation time", async () => {
  const { customerSubscriptionUpdatedEvent } =
    await import("@coursebuilder/core/schemas/stripe/customer-subscription-updated");
  // The shape @coursebuilder/commerce publishes: customerSubscriptionUpdatedEvent.parse(event).
  const published = customerSubscriptionUpdatedEvent.parse({
    id: "evt_published",
    object: "event",
    created: 1234,
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "sub_synthetic",
        object: "subscription",
        status: "active",
        customer: "cus_published",
        items: { data: [{ id: "si_1", price: { id: "price_1", product: "prod_1" } }] },
      },
    },
  });
  assert.equal(published.data.object.customer, "cus_published");
  assert.equal("created" in published, false);
  // So the router reads the customer from the payload and never asks Stripe for it.
  const h = harness();
  await handleSubscriptionBillingEvent(
    { name: UPDATED, data: { stripeEvent: published } },
    h.run,
    h.deps,
  );
  assert.deepEqual(h.routes, [{ stripeCustomerId: "cus_published" }]);
});

await test("a CB-owned billing signal reconciles its subscription; without a local row it leaves a receipt", async () => {
  const signalEventFor = (owner: "rails" | "cb") => ({
    name: "egghead/stripe-billing-signal",
    data: {
      stripeEvent: {
        id: "evt_refund",
        created: 900,
        data: { object: { id: "sub_synthetic", customer: "cus_synthetic" } },
      },
      routing: routed(owner, 900),
      signal: { type: "charge.refunded", objectId: "ch_1" },
    },
  });
  const h = harness();
  assert.equal(
    (await handleSubscriptionBillingEvent(signalEventFor("cb"), h.run, h.deps))?.status,
    "applied",
  );
  assert.deepEqual(h.routes, [], "routed at receipt");
  assert.deepEqual(h.loads, [{ id: "evt_refund", kind: "subscription_update", createdAt: 900 }]);
  const rails = harness();
  assert.equal(
    (await handleSubscriptionBillingEvent(signalEventFor("rails"), rails.run, rails.deps))?.status,
    "not-owner",
  );
  assert.deepEqual(rails.loads, []);
  // No local row: a charge from before CB held the subscription (ADR §12).
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => {
    lines.push(String(line));
  };
  try {
    const missing = harness({ reconcile: async () => ({ status: "not-ready" }) });
    assert.deepEqual(
      await handleSubscriptionBillingEvent(signalEventFor("cb"), missing.run, missing.deps),
      {
        status: "skipped",
        reason: "no-local-subscription",
      },
    );
  } finally {
    console.error = original;
  }
  assert.match(lines.join("\n"), /alert=unmatched-billing-signal/);
});

import { completedSubscriptionCheckout as completedCheckout } from "./subscription-checkout-fixture";

const unreachable = async () => assert.fail("Production must skip before executing any step");

await test("production leaves checkout, billing events and exhausted retries outside native storage", async () => {
  const production = {
    EGGHEAD_RUNTIME: "production",
    DATABASE_URL: "mysql://synthetic:synthetic@fixture.connect.psdb.cloud/synthetic",
    NEXT_PUBLIC_APP_URL: "https://example.test",
    STRIPE_SECRET_TOKEN: "sk_test_synthetic",
    STRIPE_WEBHOOK_SECRET: "synthetic-webhook-secret",
  };
  const saved = new Map(Object.keys(production).map((key) => [key, process.env[key]]));
  const steps = { run: unreachable, sendEvent: unreachable, waitForEvent: unreachable };
  const blocked = { status: "skipped", reason: "writes-blocked" };
  try {
    Object.assign(process.env, production);
    const missingReference = {
      ...completedCheckout,
      data: { object: { ...completedCheckout.data.object, subscription: null } },
    };
    assert.deepEqual(await runCheckoutCreation(completedCheckout, steps, "fixture"), blocked);
    assert.deepEqual(await runCheckoutCreation(missingReference, steps, "fixture"), blocked);
    const signal = {
      name: BILLING_SIGNAL_EVENT,
      data: { ...updated(100).data, signal: { type: "invoice.paid" } },
    };
    const results = await Promise.all(
      [updated(), deletion(), signal].map((event) =>
        handleSubscriptionBillingEvent(event, unreachable),
      ),
    );
    assert.deepEqual(results, [blocked, blocked, blocked]);
    const failed = {
      error: new Error("fixture"),
      event: { data: { event: { data: { stripeEvent: completedCheckout } } } },
    };
    const logs = mock.method(console, "error", () => {});
    try {
      await alertOnCheckoutRetriesExhausted(failed);
      alertOnRetriesExhausted(failed);
      assert.equal(logs.mock.callCount(), 2);
      for (const call of logs.mock.calls)
        assert.match(String(call.arguments[0]), /alert=retries-exhausted/);
    } finally {
      logs.mock.restore();
    }
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

function checkoutHarness(input: {
  owner?: "rails" | "cb";
  writesAllowed?: boolean;
  reconcile?: () => Promise<Awaited<ReturnType<SubscriptionBillingDeps["reconcile"]>>>;
}) {
  const steps: string[] = [];
  const created: string[] = [];
  const announced: string[] = [];
  const sentSessions = new Set<string>();
  const claims = new Set<string>();
  const collisions: string[] = [];
  const run: StepRun = async (name, work) => {
    steps.push(name);
    return JSON.parse(JSON.stringify(await work()));
  };
  const deps: CheckoutCompletedDeps = {
    writesAllowed: () => input.writesAllowed ?? true,
    reportFailure: (event, reason) =>
      reportCheckoutFailure(event, reason, async (_kind, key) => {
        if (claims.has(key)) return false;
        claims.add(key);
        return true;
      }),
    recordCollision: async (id) => {
      collisions.push(id);
    },
    routeEvent: async (route) => routed(input.owner ?? "cb", route.eventCreated),
    createRows: async (session) => {
      created.push(session.id);
      return { subscriptionId: "local-subscription", userId: "local-buyer" };
    },
    announce: async (sessionId, rows) => {
      if (sentSessions.has(sessionId)) return "already-announced";
      sentSessions.add(sessionId);
      announced.push(rows.subscriptionId);
      return "announced";
    },
    loadSnapshot: async (_stripeSubscriptionId, snapshotEvent) =>
      normalizeStripeBillingSnapshot(stripeSubscription("active"), {
        ...snapshotEvent,
        observedAt: 1000,
      }),
    reconcile:
      input.reconcile ??
      (async () => ({ status: "applied", subscriptionId: "local-subscription", assignedSeats: 1 })),
  };
  return { run, deps, steps, created, announced, claims, collisions };
}

for (const type of ["invoice.paid", "invoice.payment_succeeded", "customer.subscription.created"]) {
  void test(`${type}: unknown rows ack, and checkout races retry at any age`, async () => {
    let clock = 100_000;
    let ready = false;
    const h = harness({
      now: () => clock,
      reconcile: async () =>
        ready
          ? { status: "applied", subscriptionId: "local-subscription", assignedSeats: 1 }
          : { status: "not-ready" },
    });
    const input = {
      ...updated(100),
      name: BILLING_SIGNAL_EVENT,
      data: { ...updated(100).data, signal: { type } },
    };
    const load = h.deps.loadSnapshot;
    h.deps.loadSnapshot = async (...args) => ({
      ...(await load(...args)),
      checkoutCreatedAt: undefined,
    });
    assert.deepEqual(await handleSubscriptionBillingEvent(input, h.run, h.deps), {
      status: "skipped",
      reason: "no-local-subscription",
    });
    h.deps.loadSnapshot = load;
    await assert.rejects(handleSubscriptionBillingEvent(input, h.run, h.deps), {
      name: "SubscriptionNotReadyError",
    });
    ready = true;
    assert.equal(
      (await handleSubscriptionBillingEvent(input, h.run, h.deps)).status,
      "applied",
      "billing before checkout converges after the row appears",
    );
    ready = false;
    // A day later the race still retries: Inngest's retries bound it, then alert.
    clock += 24 * 60 * 60 * 1000;
    const alerts = mock.method(console, "error", () => {});
    try {
      await assert.rejects(handleSubscriptionBillingEvent(input, h.run, h.deps), {
        name: "SubscriptionNotReadyError",
      });
      assert.equal(alerts.mock.calls.length, 0);
    } finally {
      alerts.mock.restore();
    }
  });
}

await test("unpaid checkout cannot create a membership, announce or raise a paid access alarm", async () => {
  const fixture = checkoutHarness({});
  const result = await handleCheckoutSessionCompleted(
    {
      ...completedCheckout,
      data: { object: { ...completedCheckout.data.object, payment_status: "unpaid" } },
    },
    fixture.run,
    fixture.deps,
  );
  assert.deepEqual(result, { status: "skipped", reason: "unpaid-or-other-mode" });
  assert.deepEqual(fixture.steps, []);
  assert.equal(fixture.claims.size, 0);
});

await test("duplicate checkout delivery announces only once by session", async () => {
  let delivered = false;
  const fixture = checkoutHarness({
    reconcile: async () => {
      if (delivered)
        return { status: "unchanged", subscriptionId: "local-subscription", assignedSeats: 1 };
      delivered = true;
      return { status: "applied", subscriptionId: "local-subscription", assignedSeats: 1 };
    },
  });
  await handleCheckoutSessionCompleted(completedCheckout, fixture.run, fixture.deps);
  await handleCheckoutSessionCompleted(completedCheckout, fixture.run, fixture.deps);
  assert.deepEqual(fixture.announced, ["local-subscription"]);
});

await test("a cancellation before checkout commits its row wins over the first Stripe read", async () => {
  const fixture = checkoutHarness({});
  const observations: string[] = [];
  fixture.deps.loadSnapshot = async (_id, event) => {
    const status = fixture.created.length === 0 ? "active" : "canceled";
    observations.push(status);
    return normalizeStripeBillingSnapshot(stripeSubscription(status), {
      ...event,
      observedAt: 1_000 + observations.length,
    });
  };
  fixture.deps.reconcile = async (snapshot) => {
    assert.equal(snapshot.status, "canceled");
    return { status: "applied", subscriptionId: "local-subscription", assignedSeats: 1 };
  };
  await handleCheckoutSessionCompleted(completedCheckout, fixture.run, fixture.deps);
  assert.deepEqual(observations, ["active", "canceled"]);
  assert.deepEqual(fixture.announced, []);
  assert.equal(fixture.claims.size, 0);
});

await test("trial and paid checkout skips alarm once per session, including identity collisions", async () => {
  const fixture = checkoutHarness({});
  fixture.deps.createRows = async () => {
    throw new SubscriptionDataError("subscription-identity-collision", "fixture collision");
  };
  const alerts = mock.method(console, "error", () => {});
  const event = {
    ...completedCheckout,
    data: { object: { ...completedCheckout.data.object, payment_status: "no_payment_required" } },
  };
  try {
    await handleCheckoutSessionCompleted(event, fixture.run, fixture.deps);
    await handleCheckoutSessionCompleted(event, fixture.run, fixture.deps);
    assert.equal(
      alerts.mock.calls.filter((call) =>
        String(call.arguments[0]).includes("alert=paid-checkout-without-access"),
      ).length,
      1,
    );
    assert.deepEqual(fixture.collisions, ["sub_synthetic", "sub_synthetic"]);
    assert.deepEqual(fixture.announced, []);
  } finally {
    alerts.mock.restore();
  }
});

await test("completed checkout with null subscription acknowledges before reads and alerts if paid", async () => {
  const fixture = checkoutHarness({});
  const alerts = mock.method(console, "error", () => {});
  try {
    assert.deepEqual(
      await handleCheckoutSessionCompleted(
        {
          ...completedCheckout,
          data: { object: { ...completedCheckout.data.object, subscription: null } },
        },
        fixture.run,
        fixture.deps,
      ),
      { status: "skipped", reason: "missing-subscription" },
    );
    assert.deepEqual(fixture.steps, ["record checkout access hold"]);
    assert.deepEqual(fixture.created, []);
    assert.ok(
      alerts.mock.calls.some((call) =>
        String(call.arguments[0]).includes("alert=paid-checkout-without-access"),
      ),
    );
  } finally {
    alerts.mock.restore();
  }
});

// Every hold the checkout function records leaves the same two receipts: the
// session's access alarm, then, after the alert line, the subscription's held
// receipt. The park alert itself stays loud.
await mapInOrder(
  [
    ...SUBSCRIPTION_DATA_ERROR_CODES.filter((code) => code !== "not-egghead").map((code) => ({
      code,
      at: "fulfilment" as const,
    })),
    { code: "unsupported-stripe-shape" as const, at: "billing read" as const },
  ],
  ({ code, at }) =>
    test(`a checkout held at ${at} (${code}) claims its alarm, alerts, then claims its held receipt`, async () => {
      const fixture = checkoutHarness({});
      const claimed: unknown[] = [];
      fixture.deps.reportFailure = (event, reason, _claim, held) =>
        reportCheckoutFailure(
          event,
          reason,
          async (kind, key) => {
            claimed.push({ kind, key });
            return true;
          },
          held,
          async () => false,
        );
      const fail = async () => {
        throw new SubscriptionDataError(code, "hold fixture");
      };
      if (at === "fulfilment") fixture.deps.createRows = fail;
      else fixture.deps.loadSnapshot = fail;
      const alerts = mock.method(console, "error", () => {});
      try {
        assert.deepEqual(
          await handleCheckoutSessionCompleted(completedCheckout, fixture.run, fixture.deps),
          { status: "skipped", reason: code },
        );
        assert.deepEqual(claimed, [
          { kind: "access-alarm", key: "cs_synthetic" },
          { kind: "held", key: "sub_synthetic" },
        ]);
        assert.ok(
          alerts.mock.calls.some((call) =>
            String(call.arguments[0]).includes("alert=paid-checkout-without-access"),
          ),
        );
      } finally {
        alerts.mock.restore();
      }
    }),
);

// A held team order is recorded after its alert, whatever held it. An
// individual one has its own park, and a delivery that isn't ours records nothing.
await mapInOrder(
  [
    { name: "a held team order", team: true, code: "checkout-buyer-unverified", at: "createRows" },
    { name: "an unread team plan", team: true, code: "unsupported-stripe-shape", at: "billing" },
    { name: "a foreign plan", team: true, code: "not-egghead", at: "billing", skip: true },
    {
      name: "a held individual order",
      team: false,
      code: "checkout-buyer-unverified",
      at: "createRows",
      skip: true,
    },
  ] as const,
  (held) =>
    test(`${held.name} ${"skip" in held ? "records no" : "records its"} team hold`, async () => {
      const fixture = checkoutHarness({});
      const recorded: string[] = [];
      fixture.deps.recordTeamHold = async (sessionId) => {
        recorded.push(sessionId);
        return "held";
      };
      const fail = async () => {
        throw new SubscriptionDataError(held.code, "hold fixture");
      };
      if (held.at === "createRows") fixture.deps.createRows = fail;
      else fixture.deps.loadSnapshot = fail;
      const { object } = completedCheckout.data;
      const event = {
        ...completedCheckout,
        data: {
          object: held.team
            ? { ...object, metadata: { ...object.metadata, egghead_team_evidence: "invalid" } }
            : object,
        },
      };
      const alerts = mock.method(console, "error", () => {});
      try {
        assert.deepEqual(await handleCheckoutSessionCompleted(event, fixture.run, fixture.deps), {
          status: "skipped",
          reason: held.code,
        });
      } finally {
        alerts.mock.restore();
      }
      const last = fixture.steps.slice(-2);
      if ("skip" in held) {
        assert.deepEqual(recorded, []);
        assert.ok(!last.includes("record held team order"));
      } else {
        assert.deepEqual(recorded, ["cs_synthetic"]);
        assert.deepEqual(last, ["record checkout access hold", "record held team order"]);
      }
    }),
);

await test("a held team order whose record step runs out of retries still ends held, with one more alert", async () => {
  const fixture = checkoutHarness({});
  fixture.deps.recordTeamHold = async () => {
    const message = "No answer about buyer@example.invalid";
    throw Object.assign(new Error(message), { name: "StepError", code: "ECONNRESET" });
  };
  fixture.deps.createRows = async () => {
    throw new SubscriptionDataError("checkout-buyer-unverified", "hold fixture");
  };
  const { object } = completedCheckout.data;
  const metadata = { ...object.metadata, egghead_team_evidence: "invalid" };
  const event = { ...completedCheckout, data: { object: { ...object, metadata } } };
  const alerts = mock.method(console, "error", () => {});
  try {
    assert.deepEqual(await handleCheckoutSessionCompleted(event, fixture.run, fixture.deps), {
      status: "skipped",
      reason: "checkout-buyer-unverified",
    });
    const lines = alerts.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.includes("alert=team-hold-unrecorded "));
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? "",
      /"reason":"failed","name":"StepError","type":null,"code":"ECONNRESET"/,
    );
    assert.doesNotMatch(lines[0] ?? "", /buyer@/);
  } finally {
    alerts.mock.restore();
  }
  assert.ok(fixture.steps.includes("record checkout access hold"));
});

await test("a checkout failure with rows, or with no subscription, writes no held receipt", async () => {
  const fixture = checkoutHarness({});
  const claimed: unknown[] = [];
  fixture.deps.reportFailure = (event, reason, _claim, held) =>
    reportCheckoutFailure(
      event,
      reason,
      async (kind, key) => {
        claimed.push({ kind, key });
        return true;
      },
      held,
      async () => false,
    );
  const alerts = mock.method(console, "error", () => {});
  try {
    await handleCheckoutSessionCompleted(
      {
        ...completedCheckout,
        data: { object: { ...completedCheckout.data.object, subscription: null } },
      },
      fixture.run,
      fixture.deps,
    );
  } finally {
    alerts.mock.restore();
  }
  assert.deepEqual(claimed, [{ kind: "access-alarm", key: "cs_synthetic" }]);
});

// A held receipt quiets billing, so it means the alert was logged: it is
// written after the line, and the line repeats until it exists (Opus, PR 252).
function receiptStore(failHeld = false) {
  const kept = new Map<string, string>();
  return {
    kept,
    claim: async (kind: string, key: string, reason: string) => {
      if (kind === "held" && failHeld) throw new Error("crash before the held receipt");
      if (kept.has(`${kind}:${key}`)) return false;
      kept.set(`${kind}:${key}`, reason);
      return true;
    },
    heldExists: async (key: string) => kept.has(`held:${key}`),
  };
}
async function reportHold(store: ReturnType<typeof receiptStore>, reason: string) {
  const alerts = mock.method(console, "error", () => {});
  try {
    const outcome = await reportCheckoutFailure(
      completedCheckout,
      reason,
      store.claim,
      "sub_synthetic",
      store.heldExists,
    ).then(
      () => "done",
      (error: unknown) => (error instanceof Error ? error.message : "unknown"),
    );
    const lines = alerts.mock.calls
      .map((call) => String(call.arguments[0]))
      .filter((line) => line.includes("alert=paid-checkout-without-access"));
    return { outcome, lines: lines.map((line) => line.includes(reason)) };
  } finally {
    alerts.mock.restore();
  }
}

await test("a retry after a crash between the alarm claim and its line still alerts, then holds", async () => {
  const store = receiptStore();
  // The crashed attempt claimed the alarm and logged nothing.
  await store.claim("access-alarm", "cs_synthetic", "signup-park-overlap");
  assert.deepEqual(await reportHold(store, "signup-park-overlap"), {
    outcome: "done",
    lines: [true],
  });
  assert.equal(store.kept.get("held:sub_synthetic"), "signup-park-overlap");
});

await test("a crash after the line and before the held receipt leaves billing loud, and the retry alerts again", async () => {
  const crashing = receiptStore(true);
  assert.deepEqual(await reportHold(crashing, "checkout-buyer-unverified"), {
    outcome: "crash before the held receipt",
    lines: [true],
  });
  assert.equal(await crashing.heldExists("sub_synthetic"), false, "billing stays loud");
  // The same crash on a retry, whose alarm was claimed earlier: it still logs first.
  const retrying = receiptStore(true);
  retrying.kept.set("access-alarm:cs_synthetic", "checkout-buyer-unverified");
  assert.deepEqual(await reportHold(retrying, "checkout-buyer-unverified"), {
    outcome: "crash before the held receipt",
    lines: [true],
  });
  const store = receiptStore();
  store.kept.set("access-alarm:cs_synthetic", "checkout-buyer-unverified");
  assert.deepEqual(await reportHold(store, "checkout-buyer-unverified"), {
    outcome: "done",
    lines: [true],
  });
  assert.equal(await store.heldExists("sub_synthetic"), true);
});

await test("a hold after an earlier retries-exhausted alarm alerts once with its hold code, and its redelivery is quiet", async () => {
  const store = receiptStore();
  store.kept.set("access-alarm:cs_synthetic", "retries-exhausted");
  assert.deepEqual(await reportHold(store, "checkout-offer-mismatch"), {
    outcome: "done",
    lines: [true],
  });
  assert.deepEqual(await reportHold(store, "checkout-offer-mismatch"), {
    outcome: "done",
    lines: [],
  });
  assert.deepEqual(
    [store.kept.get("access-alarm:cs_synthetic"), store.kept.get("held:sub_synthetic")],
    ["retries-exhausted", "checkout-offer-mismatch"],
  );
});

await test("a held read that fails on every attempt still logs the new alarm's line, once", async () => {
  const store = receiptStore();
  const failing = {
    ...store,
    heldExists: async () => {
      throw new Error("held read failed");
    },
  };
  assert.deepEqual(await reportHold(failing, "signup-park-overlap"), {
    outcome: "held read failed",
    lines: [true],
  });
  assert.deepEqual(await reportHold(failing, "signup-park-overlap"), {
    outcome: "held read failed",
    lines: [],
  });
  assert.equal(store.kept.has("held:sub_synthetic"), false, "billing stays loud");
});

await test("checkout tenant refusal happens before merchant, organization, subscription and announcement writes", async () => {
  const fixture = checkoutHarness({});
  fixture.deps.loadSnapshot = async () => {
    throw new SubscriptionDataError("not-egghead", "tenant fixture");
  };
  const alerts = mock.method(console, "error", () => {});
  try {
    assert.deepEqual(
      await handleCheckoutSessionCompleted(completedCheckout, fixture.run, fixture.deps),
      { status: "skipped", reason: "not-egghead" },
    );
    assert.equal(fixture.claims.size, 0);
    assert.equal(
      alerts.mock.calls.some((call) =>
        String(call.arguments[0]).includes("alert=paid-checkout-without-access"),
      ),
      false,
    );
  } finally {
    alerts.mock.restore();
  }
  assert.deepEqual(fixture.created, []);
  assert.deepEqual(fixture.announced, []);
});

await test("checkout completion: blocked or Rails-owned creates no rows and a newer invoice can grant the first seat", async () => {
  // Writes blocked: nothing read, routed, created or announced.
  const blocked = checkoutHarness({ writesAllowed: false });
  assert.deepEqual(
    await handleCheckoutSessionCompleted(completedCheckout, blocked.run, blocked.deps),
    {
      status: "skipped",
      reason: "writes-blocked",
    },
  );
  assert.deepEqual([blocked.steps, blocked.created, blocked.announced], [[], [], []]);
  // Rails owns the customer: routed before any row exists, then acknowledged.
  const rails = checkoutHarness({ owner: "rails" });
  assert.deepEqual(await handleCheckoutSessionCompleted(completedCheckout, rails.run, rails.deps), {
    status: "not-owner",
    owner: "rails",
  });
  assert.deepEqual(rails.steps, ["route event ownership"]);
  assert.equal(rails.claims.size, 0);
  assert.deepEqual([rails.created, rails.announced], [[], []]);
  // Reconcile skips undecodable data or finds another owner: rows exist, no announcement.
  const skipped = checkoutHarness({
    reconcile: async () => {
      throw new SubscriptionDataError("unsupported-stripe-shape", "synthetic");
    },
  });
  assert.deepEqual(
    await handleCheckoutSessionCompleted(completedCheckout, skipped.run, skipped.deps),
    {
      status: "skipped",
      reason: "unsupported-stripe-shape",
    },
  );
  assert.deepEqual(skipped.announced, []);
  const foreign = checkoutHarness({
    reconcile: async () => ({ status: "not-owner", subscriptionId: null }),
  });
  assert.equal(
    (await handleCheckoutSessionCompleted(completedCheckout, foreign.run, foreign.deps))?.status,
    "not-owner",
  );
  assert.deepEqual(foreign.announced, []);
  // An invoice can reconcile first. The checkout still owes its announcement.
  const unchanged = checkoutHarness({
    reconcile: async () => ({
      status: "unchanged",
      subscriptionId: "local-subscription",
      assignedSeats: 1,
    }),
  });
  assert.equal(
    (await handleCheckoutSessionCompleted(completedCheckout, unchanged.run, unchanged.deps))
      ?.status,
    "unchanged",
  );
  assert.deepEqual(unchanged.announced, ["local-subscription"]);
  // Applied: rows created once, announced once.
  const applied = checkoutHarness({});
  const result = await handleCheckoutSessionCompleted(completedCheckout, applied.run, applied.deps);
  assert.deepEqual(result, {
    seatCount: 1,
    subscriptionId: "local-subscription",
    status: "active",
  });
  assert.deepEqual(
    [applied.created, applied.announced],
    [["cs_synthetic"], ["local-subscription"]],
  );
  assert.deepEqual(applied.steps, [
    "route event ownership",
    "load current subscription billing",
    "store signed-in subscription checkout",
    "refresh billing after checkout commit",
    "reconcile initial subscription",
  ]);
});

await test("a deleted customer's pending record waits durably instead of spending retries", async () => {
  const { DeletedCustomerPendingError } =
    await import("../apps/web/src/subscriptions/ownership-seam");
  const { MAX_DELETED_CUSTOMER_WAITS } =
    await import("../apps/web/src/inngest/subscription-billing");
  // Pending twice (the customer.deleted record has not landed), then routed.
  let pendingLeft = 2;
  const h = harness({
    routeEvent: async (input) => {
      if (pendingLeft > 0) {
        pendingLeft -= 1;
        throw new DeletedCustomerPendingError();
      }
      return routed("cb", input.eventCreated ?? 5);
    },
  });
  const waits: Array<{ customer: string; attempt: number }> = [];
  const result = await handleSubscriptionBillingEvent(
    updated(5),
    h.run,
    h.deps,
    async (customer, attempt) => {
      waits.push({ customer, attempt });
      return null;
    },
  );
  assert.equal(result.status, "applied");
  assert.deepEqual(waits, [
    { customer: "cus_synthetic", attempt: 1 },
    { customer: "cus_synthetic", attempt: 2 },
  ]);
  // Each attempt is its own memoized step, so a replay never re-decides an earlier one.
  assert.deepEqual(h.steps.slice(0, 3), [
    "route event ownership",
    "route event ownership after wait 1",
    "route event ownership after wait 2",
  ]);
  // Without a durable wait (or past the cap) the pending error still throws.
  const bare = harness({
    routeEvent: async () => {
      throw new DeletedCustomerPendingError();
    },
  });
  await assert.rejects(
    handleSubscriptionBillingEvent(updated(5), bare.run, bare.deps),
    (error: unknown) => error instanceof DeletedCustomerPendingError,
  );
  let waited = 0;
  await assert.rejects(
    handleSubscriptionBillingEvent(updated(5), bare.run, bare.deps, async () => {
      waited += 1;
    }),
    (error: unknown) => error instanceof DeletedCustomerPendingError,
  );
  assert.equal(waited, MAX_DELETED_CUSTOMER_WAITS);
});

await test("recording a customer.deleted wakes the waiting runs, and a failed wake is only an alert", async () => {
  const { recordCustomerDeletion } = await import("../apps/web/src/subscriptions/webhook");
  const { DELETED_CUSTOMER_RECORDED_EVENT } =
    await import("../apps/web/src/subscriptions/webhook-contract");
  const deletedEvent = {
    id: "evt_customer_deleted",
    created: 10,
    type: "customer.deleted",
    data: { object: { id: "cus_synthetic", metadata: { egghead_owner_timeline: "cb@0" } } },
  };
  const announced: unknown[] = [];
  assert.equal(
    await recordCustomerDeletion(
      deletedEvent,
      async () => 2,
      async (event) => {
        announced.push(event);
      },
    ),
    2,
  );
  assert.deepEqual(announced, [
    { name: DELETED_CUSTOMER_RECORDED_EVENT, data: { stripeCustomerId: "cus_synthetic" } },
  ]);
  // No local rows: nothing waits on this customer, so nothing is sent.
  announced.length = 0;
  await recordCustomerDeletion(
    deletedEvent,
    async () => 0,
    async (event) => {
      announced.push(event);
    },
  );
  assert.deepEqual(announced, []);
  const lines: string[] = [];
  const original = console.error;
  console.error = (line: unknown) => {
    lines.push(String(line));
  };
  try {
    assert.equal(
      await recordCustomerDeletion(
        deletedEvent,
        async () => 1,
        async () => {
          throw new Error("inngest down");
        },
      ),
      1,
    );
  } finally {
    console.error = original;
  }
  assert.match(lines.join("\n"), /alert=deleted-customer-announce-failed/);
});

// Team seats S5 runner, first commit: a handed-over team has no checkout
// metadata, so a missing row used to be acknowledged at once. While CB owns the
// customer now, the function now sleeps and reconciles again.
await test("S5 retry: the handed-over row wait spans at least two hours", () => {
  assert.ok(HANDED_OVER_ROW_WAIT_MS * MAX_HANDED_OVER_ROW_WAITS >= 2 * 60 * 60 * 1000);
});

function handedOverHarness(input: {
  ownsAt: (check: number) => boolean;
  readyAfterWait?: number;
  checkoutCreatedAt?: number | undefined;
  status?: SubscriptionSnapshot["status"];
}) {
  const waits: number[] = [];
  let checks = 0;
  let reconciles = 0;
  const h = harness({
    reconcile: async () => {
      reconciles += 1;
      return input.readyAfterWait !== undefined && waits.length >= input.readyAfterWait
        ? { status: "applied", subscriptionId: "local-subscription", assignedSeats: 1 }
        : { status: "not-ready" };
    },
    ownsCustomerNow: async (stripeCustomerId) => {
      assert.equal(stripeCustomerId, "cus_synthetic");
      checks += 1;
      return input.ownsAt(checks);
    },
  });
  const load = h.deps.loadSnapshot;
  h.deps.loadSnapshot = async (...args) => ({
    ...(await load(...args)),
    checkoutCreatedAt: input.checkoutCreatedAt,
    ...(input.status ? { status: input.status } : {}),
  });
  const wait = async (attempt: number) => {
    waits.push(attempt);
  };
  // Reconciles after the first, which found no row before any wait.
  return { ...h, waits, wait, checks: () => checks, reconciles: () => reconciles - 1 };
}

/** Receipts go to console.info and alerts to console.error; capture both, in order. */
async function capturedErrors<T>(work: () => Promise<T>) {
  const lines: string[] = [];
  const keep = (line: unknown) => {
    lines.push(String(line));
  };
  const info = mock.method(console, "info", keep);
  const error = mock.method(console, "error", keep);
  try {
    return { result: await work(), lines };
  } finally {
    info.mock.restore();
    error.mock.restore();
  }
}

await test("S5 retry: CB owns the customer now and has no row, so the event waits and then applies", async () => {
  const h = handedOverHarness({ ownsAt: () => true, readyAfterWait: 2 });
  const result = await handleSubscriptionBillingEvent(
    updated(100),
    h.run,
    h.deps,
    undefined,
    h.wait,
  );
  assert.equal(result.status, "applied");
  assert.deepEqual(h.waits, [1, 2]);
  assert.deepEqual(
    h.steps.filter((name) => name.includes("handover") || name.includes("live ownership")),
    [
      "check live ownership",
      "reconcile subscription after handover wait 1",
      "reconcile subscription after handover wait 2",
    ],
  );
});

await test("S5 retry: after the handback lands, the event is acknowledged as before", async () => {
  const h = handedOverHarness({ ownsAt: (check) => check === 1 });
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait),
  );
  assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
  assert.deepEqual(h.waits, [1], "one wait, then the live timeline says Rails");
  assert.equal(h.checks(), 2);
  assert.ok(lines.some((line) => line.includes("no-local-subscription")));
  assert.equal(
    lines.some((line) => line.includes("handed-over-row-wait-exhausted")),
    false,
  );
});

await test("S5 retry: a handback during the sleep is acknowledged even if a row appeared (Sol r1 B1)", async () => {
  // CB owns the customer before the sleep; the handback lands during it, and a
  // row has appeared by the time the wait ends.
  const h = handedOverHarness({ ownsAt: (check) => check === 1, readyAfterWait: 1 });
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait),
  );
  assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
  assert.deepEqual(h.waits, [1]);
  assert.equal(h.reconciles(), 0, "never reconciled as CB after the flip");
  assert.ok(lines.some((line) => line.includes("receipt=no-local-subscription")));
});

await test("S5 retry: a retried reconcile reads ownership again, so a handback between retries acknowledges (PR 188)", async () => {
  // Inngest retries only the step that threw and replays every finished step
  // from memo. CB owns the customer before the sleep and on the step's first
  // attempt, which fails transiently; the handback lands before the retry.
  const h = handedOverHarness({ ownsAt: (check) => check <= 2, readyAfterWait: 1 });
  const reconcile = h.deps.reconcile;
  let failed = false;
  h.deps.reconcile = async (...args) => {
    if (h.waits.length === 1 && !failed) {
      failed = true;
      throw new Error("transient");
    }
    return reconcile(...args);
  };
  // Memoize finished steps; retry a step that throws once, as Inngest does.
  const memo = new Map<string, unknown>();
  const retryingRun: StepRun = async (name, work) => {
    if (memo.has(name)) return memo.get(name);
    h.steps.push(name);
    const attempt = async () => JSON.parse(JSON.stringify(await work()));
    const value = await attempt().catch(attempt);
    memo.set(name, value);
    return value;
  };
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), retryingRun, h.deps, undefined, h.wait),
  );
  assert.equal(failed, true, "the step failed once and was retried");
  assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
  assert.equal(h.checks(), 3, "the retry read ownership again");
  assert.equal(h.reconciles(), 0, "never reconciled as CB after the handback");
  assert.ok(lines.some((line) => line.includes("receipt=no-local-subscription")));
});

await test("S5 retry: a customer CB does not own now, and a checkout-born row, keep today's path", async () => {
  const unknown = handedOverHarness({ ownsAt: () => false });
  const plain = harness({ reconcile: async () => ({ status: "not-ready" }) });
  const loadPlain = plain.deps.loadSnapshot;
  plain.deps.loadSnapshot = async (...args) => ({
    ...(await loadPlain(...args)),
    checkoutCreatedAt: undefined,
  });
  const withWaiter = await capturedErrors(() =>
    handleSubscriptionBillingEvent(
      updated(100),
      unknown.run,
      unknown.deps,
      undefined,
      unknown.wait,
    ),
  );
  const today = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), plain.run, plain.deps),
  );
  assert.deepEqual(withWaiter.result, today.result);
  assert.deepEqual(unknown.waits, []);
  assert.deepEqual(
    unknown.steps.filter((name) => name !== "check live ownership"),
    plain.steps,
    "one ownership read, nothing else added",
  );
  assert.deepEqual(withWaiter.lines, today.lines);
  // A checkout-born subscription, however old, retries for its row instead.
  const checkout = handedOverHarness({ ownsAt: () => true, checkoutCreatedAt: 1 });
  checkout.deps.now = () => 1000 + 24 * 60 * 60 * 1000;
  await assert.rejects(
    handleSubscriptionBillingEvent(
      updated(100),
      checkout.run,
      checkout.deps,
      undefined,
      checkout.wait,
    ),
    { name: "SubscriptionNotReadyError" },
  );
  assert.deepEqual(checkout.waits, []);
  assert.equal(checkout.checks(), 0);
});

await test("S5 retry: waits that run out raise a value-free alert naming the event and subscription", async () => {
  const h = handedOverHarness({ ownsAt: () => true });
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait),
  );
  assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
  assert.equal(h.waits.length, MAX_HANDED_OVER_ROW_WAITS);
  const alerts = lines.filter((line) => line.includes("alert=handed-over-row-wait-exhausted"));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0] ?? "", /evt_synthetic/);
  assert.match(alerts[0] ?? "", /sub_synthetic/);
  assert.equal(/cus_synthetic|@|example/.test(alerts[0] ?? ""), false);
});

/** `updated` when no type is given, a final cancellation for `deleted`, or the
 * billing signal of that type.
 */
const billingEvent = (type?: string) => {
  if (!type) return updated(100);
  if (type === "deleted") return { ...updated(100), name: SUBSCRIPTION_DELETED_EVENT };
  return { name: BILLING_SIGNAL_EVENT, data: { ...updated(100).data, signal: { type } } };
};

// One at a time: each captures the console. CB owns the customer, as it does for
// a card tester's guest checkout. A team checkout inside its window is the same.
await mapInOrder(
  (["incomplete", "incomplete_expired"] as const).flatMap((status) =>
    ["invoice.payment_failed", "customer.subscription.created", undefined].flatMap((type) =>
      [undefined, 100].map((checkoutCreatedAt) => ({ status, type, checkoutCreatedAt })),
    ),
  ),
  ({ status, type, checkoutCreatedAt }) =>
    test(`never paid: ${type ?? "an update"} for an ${status} ${checkoutCreatedAt ? "team checkout" : "subscription"} with no row is a quiet receipt, at once`, async () => {
      const h = handedOverHarness({ ownsAt: () => true, status, checkoutCreatedAt });
      const { result, lines } = await capturedErrors(() =>
        handleSubscriptionBillingEvent(billingEvent(type), h.run, h.deps, undefined, h.wait),
      );
      assert.deepEqual(result, { status: "skipped", reason: "never-paid-subscription" });
      assert.deepEqual(lines, [
        `[egghead-subscriptions] receipt=never-paid-subscription {"stripeEventId":"evt_synthetic","stripeSubscriptionId":"sub_synthetic"${
          type ? `,"signal":"${type}"` : ""
        }}`,
      ]);
      assert.deepEqual([h.waits, h.checks()], [[], 0]);
    }),
);

await test("never paid: a row that does exist is still reconciled", async () => {
  const h = handedOverHarness({
    ownsAt: () => true,
    status: "incomplete_expired",
    readyAfterWait: 0,
  });
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait),
  );
  assert.equal(result.status, "applied");
  assert.deepEqual(lines, []);
});

// Everything else with no row keeps its wait and its alert: any other status,
// and any event saying money moved, whatever status was read.
await mapInOrder(
  [
    ...(["active", "trialing", "past_due", "unpaid", "paused", "canceled"] as const).flatMap(
      (each) => [
        [each, undefined] as const,
        [each, "customer.subscription.created"] as const,
        [each, "invoice.payment_failed"] as const,
      ],
    ),
    ...(["incomplete", "incomplete_expired"] as const).flatMap((each) => [
      [each, "invoice.paid"] as const,
      [each, "invoice.payment_succeeded"] as const,
      [each, "charge.refunded"] as const,
      [each, "charge.dispute.created"] as const,
    ]),
    ["canceled", "deleted"] as const,
  ],
  ([status, type]) =>
    test(`never paid does not cover ${type ?? "an update"} for ${status}: it waits, then alerts`, async () => {
      const h = handedOverHarness({ ownsAt: () => true, status });
      const { result, lines } = await capturedErrors(() =>
        handleSubscriptionBillingEvent(billingEvent(type), h.run, h.deps, undefined, h.wait),
      );
      assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
      assert.equal(h.waits.length, MAX_HANDED_OVER_ROW_WAITS);
      assert.deepEqual(
        lines.filter((line) => line.includes("alert=")),
        [
          '[egghead-subscriptions] alert=handed-over-row-wait-exhausted {"stripeEventId":"evt_synthetic","stripeSubscriptionId":"sub_synthetic"}',
        ],
      );
    }),
);

// Stripe reports the 23-hour expiry as an update, which is quiet above. A
// deletion in any status but `canceled` is refused before the quiet rule.
await mapInOrder(["incomplete_expired", "active"] as const, (status) =>
  test(`never paid does not cover a deletion still ${status}: it is refused, and alerts`, async () => {
    const h = handedOverHarness({ ownsAt: () => true });
    const read = (event: Parameters<typeof h.deps.loadSnapshot>[1]) =>
      normalizeStripeBillingSnapshot(stripeSubscription(status), {
        ...event,
        createdAt: event.createdAt ?? 50,
        observedAt: 1000,
      });
    // Only the deletion is refused: the same subscription reads as an update.
    assert.equal(read({ id: "evt_synthetic", kind: "subscription_update" }).status, status);
    h.deps.loadSnapshot = async (_id, event) => read(event);
    const { result, lines } = await capturedErrors(() =>
      handleSubscriptionBillingEvent(billingEvent("deleted"), h.run, h.deps, undefined, h.wait),
    );
    assert.deepEqual(result, { status: "skipped", reason: "unsupported-stripe-shape" });
    assert.deepEqual(lines, [
      '[egghead-subscriptions] skipped reason=unsupported-stripe-shape {"stripeEventId":"evt_synthetic","stripeSubscriptionId":"sub_synthetic"} alert=true',
    ]);
  }),
);

await test("never paid does not cover a signal with no type, even for an incomplete subscription: it waits, then alerts", async () => {
  const h = handedOverHarness({ ownsAt: () => true, status: "incomplete" });
  const event = { name: BILLING_SIGNAL_EVENT, data: updated(100).data };
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(event, h.run, h.deps, undefined, h.wait),
  );
  assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
  assert.equal(h.waits.length, MAX_HANDED_OVER_ROW_WAITS);
  assert.equal(lines.filter((line) => line.includes("alert=handed-over-row-wait")).length, 1);
});

await test("never paid: the first card is declined quietly, then a payment with no row waits and alerts", async () => {
  const deliver = async (type: string, status: SubscriptionSnapshot["status"]) => {
    const h = handedOverHarness({ ownsAt: () => true, status });
    const { result, lines } = await capturedErrors(() =>
      handleSubscriptionBillingEvent(billingEvent(type), h.run, h.deps, undefined, h.wait),
    );
    return { reason: "reason" in result && result.reason, lines, waits: h.waits.length };
  };
  const ids = '{"stripeEventId":"evt_synthetic","stripeSubscriptionId":"sub_synthetic"';
  assert.deepEqual(await deliver("customer.subscription.created", "incomplete"), {
    reason: "never-paid-subscription",
    lines: [
      `[egghead-subscriptions] receipt=never-paid-subscription ${ids},"signal":"customer.subscription.created"}`,
    ],
    waits: 0,
  });
  // The buyer's next card works. Someone has now paid and has no access.
  assert.deepEqual(await deliver("invoice.paid", "active"), {
    reason: "no-local-subscription",
    lines: [
      `[egghead-subscriptions] receipt=no-local-subscription ${ids},"signal":"invoice.paid"}`,
      `[egghead-subscriptions] alert=handed-over-row-wait-exhausted ${ids}}`,
    ],
    waits: MAX_HANDED_OVER_ROW_WAITS,
  });
});

await test("never paid: a paid team checkout with no row still retries inside its window", async () => {
  const h = handedOverHarness({ ownsAt: () => true, status: "active", checkoutCreatedAt: 100 });
  await assert.rejects(
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait),
    { name: "SubscriptionNotReadyError" },
  );
});

// Native guest individual checkouts (signup=native plus signup_intent_id)
// get the checkout window, never the handed-over-team wait. The snapshot is
// the real normaliser over a stamped Stripe subscription, and CB owns the
// customer, so only the stamp keeps the handover wait off.
const GUEST_INTENT = "8b0a3c55-1f2e-4d6a-9b7c-2e5f8a1d3c4b";
const guestIndividualTags = {
  site: "egghead.io",
  egghead_owner: "cb",
  egghead_checkout: "membership-v1",
  egghead_checkout_id: GUEST_INTENT,
  signup: "native",
  signup_intent_id: GUEST_INTENT,
  productId: "egghead-pro",
  priceId: "egghead-pro-annual",
  bulk: "false",
};
const CHECKOUT_CREATED = 1;
const guestIndividualSubscription = (status: string, metadata: Record<string, string>) => ({
  ...stripeSubscription(status),
  created: CHECKOUT_CREATED,
  livemode: false,
  metadata,
});
function guestIndividualHarness(
  status: SubscriptionSnapshot["status"],
  nowMs: number,
  metadata: Record<string, string> = guestIndividualTags,
) {
  const waits: number[] = [];
  let checks = 0;
  const h = harness({
    now: () => nowMs,
    reconcile: async () => ({ status: "not-ready" }),
    ownsCustomerNow: async () => {
      checks += 1;
      return true;
    },
    loadSnapshot: async (_id, event) =>
      normalizeStripeBillingSnapshot(guestIndividualSubscription(status, metadata), {
        ...event,
        createdAt: event.createdAt ?? 50,
        observedAt: 1000,
      }),
  });
  const wait = async (attempt: number) => {
    waits.push(attempt);
  };
  return { ...h, waits, wait, checks: () => checks };
}
const guestIds = '{"stripeEventId":"evt_synthetic","stripeSubscriptionId":"sub_synthetic"}';

// The three checkout stamps the snapshot knows. A Stripe subscription's
// `created` is the first card tried, so a session open 35 minutes (24 hours
// signed in) can take its payment long after it.
const teamQuote = quoteTeam(
  { interval: "annual", quantity: 5 },
  { mode: "test", country: "US", pinnedPrice: "price_annual" },
);
assert.ok(teamQuote);
const checkoutKinds = {
  "signed-in": {
    site: "egghead.io",
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    egghead_checkout_id: GUEST_INTENT,
    userId: "buyer",
    organizationId: "org",
    productId: "egghead-pro",
    priceId: "egghead-pro-annual",
    bulk: "false",
  },
  "guest team": teamCheckoutMetadata({
    action: "team-signup-checkout",
    quote: teamQuote,
    quantity: teamQuote.quantity,
    orderKey: teamOrderKey(teamQuote),
    expiresAt: 1,
    signupIntentId: GUEST_INTENT,
    attempt: 1,
    email: "buyer@example.invalid",
  }),
  "guest individual": guestIndividualTags,
};
const minute = (n: number) => CHECKOUT_CREATED * 1000 + n * 60 * 1000;

await mapInOrder(Object.entries(checkoutKinds), ([kind, tags]) =>
  test(`a ${kind} payment at minute 20 whose event beats its row retries, with no alert and no handover wait`, async () => {
    const h = guestIndividualHarness("active", minute(20), tags);
    assert.equal(
      normalizeStripeBillingSnapshot(guestIndividualSubscription("active", tags), {
        id: "evt_synthetic",
        kind: "subscription_update",
        createdAt: 50,
        observedAt: 1000,
      }).checkoutCreatedAt,
      CHECKOUT_CREATED,
      "the stamp is recognised",
    );
    const { result, lines } = await capturedErrors(() =>
      handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait).then(
        (value) => ({ settled: value }),
        (error: unknown) => ({ thrown: error instanceof Error ? error.name : "unknown" }),
      ),
    );
    assert.deepEqual(result, { thrown: "SubscriptionNotReadyError" });
    assert.deepEqual(lines, []);
    assert.deepEqual([h.waits, h.checks()], [[], 0]);
  }),
);

await test("a native guest individual stamp gives the snapshot its checkout time; a broken stamp does not", () => {
  const event = {
    id: "evt_synthetic",
    kind: "subscription_update" as const,
    createdAt: 50,
    observedAt: 1000,
  };
  const stamped = normalizeStripeBillingSnapshot(
    guestIndividualSubscription("active", guestIndividualTags),
    event,
  );
  assert.equal(stamped.checkoutCreatedAt, CHECKOUT_CREATED);
  for (const broken of [
    { ...guestIndividualTags, signup_intent_id: "0c0a3c55-1f2e-4d6a-9b7c-2e5f8a1d3c4b" },
    { ...guestIndividualTags, egghead_team: "1" },
    { ...guestIndividualTags, userId: "user" },
    { ...guestIndividualTags, egghead_owner: "rails" },
  ])
    assert.equal(
      normalizeStripeBillingSnapshot(guestIndividualSubscription("active", broken), event)
        .checkoutCreatedAt,
      undefined,
    );
});

/** Inngest's default: the first attempt and 4 retries, each throwing while
 * the row is missing, then the function's failure handler. */
async function untilRetriesRunOut(
  event: Parameters<typeof handleSubscriptionBillingEvent>[0],
  h: ReturnType<typeof guestIndividualHarness>,
) {
  return capturedErrors(async () => {
    const thrown: unknown[] = [];
    await mapInOrder([1, 2, 3, 4, 5], () =>
      handleSubscriptionBillingEvent(event, h.run, h.deps, undefined, h.wait).then(
        () => assert.fail("a missing row must throw for Inngest to retry"),
        (error: unknown) => {
          thrown.push(error);
        },
      ),
    );
    const last = thrown.at(-1);
    assert.equal(last instanceof Error && last.name, "SubscriptionNotReadyError");
    alertOnRetriesExhausted({
      error: last,
      event: { name: "inngest/function.failed", data: { event } },
    });
    return thrown.length;
  });
}
const exhausted = (signal: string) =>
  `[egghead-subscriptions] alert=not-ready-retries-exhausted {"function":"${signal}","stripeEventId":"evt_synthetic","stripeSubscriptionId":"sub_synthetic","error":"SubscriptionNotReadyError"}`;

// A paid checkout with no row and no held receipt: a payment on an expired
// session (nothing parks) or a missed delivery (paid, no seat, not parked).
// Each of its Stripe events retries, runs out and alerts once, naming the
// subscription, because someone paid and needs help.
await test("a paid checkout with no row and no hold (expired session, missed delivery) alerts not-ready-retries-exhausted for each event", async () => {
  const lines: string[] = [];
  await mapInOrder(
    ["customer.subscription.created", "invoice.paid", "invoice.payment_succeeded", undefined],
    async (type) => {
      const h = guestIndividualHarness("active", minute(2));
      const event = billingEvent(type);
      const run = await untilRetriesRunOut(event, h);
      assert.equal(run.result, 5);
      assert.deepEqual([h.waits, h.checks()], [[], 0]);
      lines.push(...run.lines.filter((line) => line.includes("alert=")));
    },
  );
  assert.deepEqual(lines, [
    exhausted(BILLING_SIGNAL_EVENT),
    exhausted(BILLING_SIGNAL_EVENT),
    exhausted(BILLING_SIGNAL_EVENT),
    exhausted(UPDATED),
  ]);
});

await test("the cancel of a paid checkout with no row and no hold retries, then alerts not-ready-retries-exhausted naming it", async () => {
  const h = guestIndividualHarness("canceled", minute(10));
  const event = billingEvent("deleted");
  const run = await untilRetriesRunOut(event, h);
  assert.deepEqual([h.waits, h.checks()], [[], 0]);
  assert.deepEqual(
    run.lines.filter((line) => line.includes("alert=")),
    [exhausted(SUBSCRIPTION_DELETED_EVENT)],
  );
});

// A held signup: the checkout function parked it (any hold code) and wrote its
// held receipt with the park's alarm. Its own events then say so in a receipt
// and never exhaust retries; the park alert is the one alarm.
const heldReceipt = (signal: string) =>
  `[egghead-subscriptions] receipt=held-checkout {"stripeEventId":"evt_synthetic","stripeSubscriptionId":"sub_synthetic"${signal ? `,"signal":"${signal}"` : ""}}`;
function heldHarness(
  status: SubscriptionSnapshot["status"],
  nowMs: number,
  heldAfter = 0,
  heldAt: number | null = nowMs,
) {
  const h = guestIndividualHarness(status, nowMs);
  const asked: string[] = [];
  h.deps.checkoutHeldSince = async (stripeSubscriptionId) => {
    asked.push(stripeSubscriptionId);
    return asked.length > heldAfter ? heldAt : null;
  };
  return { ...h, asked };
}
const settle = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ settled: value }),
    (error: unknown) => ({ thrown: error instanceof Error ? error.name : "unknown" }),
  );

await test("a held signup's own events and its cancel are acknowledged with a receipt, never an alert", async () => {
  const seen: unknown[] = [];
  const lines: string[] = [];
  await mapInOrder(
    [
      { type: "customer.subscription.created", status: "active" },
      { type: "invoice.paid", status: "active" },
      { type: "invoice.payment_succeeded", status: "active" },
      { type: undefined, status: "active" },
      { type: "deleted", status: "canceled" },
    ] as const,
    async ({ type, status }) => {
      const h = heldHarness(status, minute(2));
      const run = await capturedErrors(() =>
        settle(
          handleSubscriptionBillingEvent(billingEvent(type), h.run, h.deps, undefined, h.wait),
        ),
      );
      seen.push(run.result);
      assert.deepEqual(h.asked, ["sub_synthetic"]);
      assert.deepEqual([h.waits, h.checks()], [[], 0]);
      lines.push(...run.lines);
    },
  );
  assert.deepEqual(
    seen,
    Array.from({ length: 5 }, () => ({ settled: { status: "skipped", reason: "held-checkout" } })),
  );
  assert.deepEqual(
    lines.filter((line) => line.includes("alert=")),
    [],
  );
});

await test("a held signup's receipt line is plain and names the subscription and signal", async () => {
  const h = heldHarness("active", minute(2));
  const info: string[] = [];
  const spy = mock.method(console, "info", (line: unknown) => {
    info.push(String(line));
  });
  try {
    await handleSubscriptionBillingEvent(
      billingEvent("invoice.paid"),
      h.run,
      h.deps,
      undefined,
      h.wait,
    );
  } finally {
    spy.mock.restore();
  }
  assert.deepEqual(
    info.filter((line) => line.includes("held-checkout")),
    [heldReceipt("invoice.paid")],
  );
});

await test("an event that beats the park retries, and goes quiet on the retry after the park", async () => {
  // The hold check runs inside the retrying step, on every attempt.
  const h = heldHarness("active", minute(1), 1);
  const event = billingEvent("invoice.paid");
  const memo = new Map<string, unknown>();
  const run: StepRun = async (name, work) => {
    if (!memo.has(name)) memo.set(name, JSON.parse(JSON.stringify(await work())));
    return memo.get(name);
  };
  const { result, lines } = await capturedErrors(async () => [
    await settle(handleSubscriptionBillingEvent(event, run, h.deps, undefined, h.wait)),
    await settle(handleSubscriptionBillingEvent(event, run, h.deps, undefined, h.wait)),
  ]);
  assert.deepEqual(result, [
    { thrown: "SubscriptionNotReadyError" },
    { settled: { status: "skipped", reason: "held-checkout" } },
  ]);
  assert.equal(h.asked.length, 2);
  assert.deepEqual(
    lines.filter((line) => line.includes("alert=")),
    [],
  );
});

// A hold stays quiet for 7 days. The shortest plan is monthly, so a renewal on
// a hold nobody finished alerts: the buyer was charged again (Yolk, PR 252).
const DAY = 24 * 60 * 60 * 1000;
const paidOutcome = async (nowMs: number, heldAt: number | null) => {
  const h = heldHarness("active", nowMs, 0, heldAt);
  const { result, lines } = await capturedErrors(() =>
    settle(
      handleSubscriptionBillingEvent(
        billingEvent("invoice.paid"),
        h.run,
        h.deps,
        undefined,
        h.wait,
      ),
    ),
  );
  return { result, alerts: lines.filter((line) => line.includes("alert=")).length };
};
const quiet = { result: { settled: { status: "skipped", reason: "held-checkout" } }, alerts: 0 };
const retries = { result: { thrown: "SubscriptionNotReadyError" }, alerts: 0 };

await test("a held subscription's invoice.paid is quiet on day 1 and throws to retry on day 30", async () => {
  const heldAt = minute(2);
  assert.deepEqual(
    await mapInOrder([heldAt + DAY, heldAt + 30 * DAY], (nowMs) => paidOutcome(nowMs, heldAt)),
    [quiet, retries],
  );
});

await test("a hold is quiet until just before 7 days, and not from 7 days on", async () => {
  const heldAt = minute(2);
  assert.deepEqual(
    await mapInOrder([heldAt, heldAt + HELD_QUIET_MS - 1, heldAt + HELD_QUIET_MS], (nowMs) =>
      paidOutcome(nowMs, heldAt),
    ),
    [quiet, quiet, retries],
  );
  assert.equal(HELD_QUIET_MS, 7 * DAY);
});

await test("a held receipt with no readable time, or a time after now, stays loud", async () => {
  const nowMs = minute(2);
  assert.deepEqual(await mapInOrder([null, nowMs + 1], (heldAt) => paidOutcome(nowMs, heldAt)), [
    retries,
    retries,
  ]);
});

await test("a held receipt never quiets a row that exists or a never-paid event", async () => {
  const applied = heldHarness("active", minute(2));
  applied.deps.reconcile = async () => ({
    status: "applied",
    subscriptionId: "local",
    assignedSeats: 1,
  });
  assert.equal(
    (
      await handleSubscriptionBillingEvent(
        updated(100),
        applied.run,
        applied.deps,
        undefined,
        applied.wait,
      )
    ).status,
    "applied",
  );
  const unpaid = heldHarness("incomplete", minute(2));
  assert.deepEqual(
    await capturedErrors(() =>
      handleSubscriptionBillingEvent(updated(100), unpaid.run, unpaid.deps, undefined, unpaid.wait),
    ).then(({ result }) => result),
    { status: "skipped", reason: "never-paid-subscription" },
  );
  assert.deepEqual([applied.asked, unpaid.asked], [[], []]);
});

// Inngest memoizes a step that returned, so a retry reuses the first Stripe
// read. A retry that runs after its row appeared and was canceled therefore
// carries an old `active` read; reconcileBilling must leave the row canceled.
await test("a paid event retrying with an old active read leaves a row canceled since", async () => {
  const h = guestIndividualHarness("active", minute(2));
  let loads = 0;
  const load = h.deps.loadSnapshot;
  h.deps.loadSnapshot = async (id, about) => {
    loads += 1;
    return load(id, about);
  };
  let row: SubscriptionState | null = null;
  let outcome = "";
  h.deps.reconcile = async (snapshot) => {
    if (!row) return { status: "not-ready" };
    const result = reconcileBilling(row, snapshot);
    row = result.state;
    outcome = result.status;
    return { status: result.status, subscriptionId: "local", assignedSeats: 1 };
  };
  // As Inngest does: a step that returned is replayed, one that threw runs again.
  const memo = new Map<string, unknown>();
  const run: StepRun = async (name, work) => {
    if (!memo.has(name)) memo.set(name, JSON.parse(JSON.stringify(await work())));
    return memo.get(name);
  };
  const event = billingEvent("invoice.paid");
  await assert.rejects(handleSubscriptionBillingEvent(event, run, h.deps, undefined, h.wait), {
    name: "SubscriptionNotReadyError",
  });
  // Fulfilment writes the row, then support cancels it, both seen after the
  // first read (observedAt 1000).
  const fulfilled = reconcileBilling(
    {
      ownerId: "buyer",
      kind: "individual",
      seats: 1,
      status: "active",
      currentPeriodEnd: 5000,
      revision: null,
      reduction: null,
      assignments: [{ userId: "buyer", assignedAt: 1 }],
    },
    {
      stripeSubscriptionId: "sub_synthetic",
      status: "active",
      seats: 1,
      currentPeriodEnd: 5000,
      event: { id: "evt_checkout", kind: "checkout", createdAt: 60, observedAt: 1500 },
    },
  ).state;
  row = reconcileBilling(fulfilled, {
    stripeSubscriptionId: "sub_synthetic",
    status: "canceled",
    seats: 1,
    currentPeriodEnd: null,
    event: { id: "evt_deleted", kind: "subscription_deleted", createdAt: 70, observedAt: 2000 },
  }).state;
  assert.equal(row.status, "canceled");
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(event, run, h.deps, undefined, h.wait),
  );
  assert.equal(loads, 1, "the retry reused the first Stripe read");
  assert.equal(outcome, "unchanged");
  assert.equal(row.status, "canceled");
  assert.deepEqual(result, { status: "unchanged", subscriptionId: "local" });
  assert.deepEqual(
    lines.filter((line) => line.includes("alert=")),
    [],
  );
});

// A refund can't race a checkout, so it never retries: at any age, held or
// not, it alerts unmatched-billing-signal at once, naming the subscription.
await mapInOrder(
  [
    { status: "canceled", at: 10, held: false },
    { status: "active", at: 10, held: false },
    { status: "canceled", at: 24 * 60, held: false },
    { status: "canceled", at: 10, held: true },
    { status: "active", at: 24 * 60, held: true },
  ] as const,
  ({ status, at, held }) =>
    test(`a ${held ? "held" : "paid, unheld"} checkout's refund (${status}, minute ${at}) alerts only unmatched-billing-signal, at once`, async () => {
      const h = held ? heldHarness(status, minute(at)) : guestIndividualHarness(status, minute(at));
      const { result, lines } = await capturedErrors(() =>
        handleSubscriptionBillingEvent(
          billingEvent("charge.refunded"),
          h.run,
          h.deps,
          undefined,
          h.wait,
        ),
      );
      assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
      assert.deepEqual([h.waits, h.checks()], [[], 0]);
      assert.deepEqual(
        lines.filter((line) => line.includes("alert=")),
        [`[egghead-subscriptions] alert=unmatched-billing-signal ${guestIds}`],
      );
    }),
);

await test("the alert names only a sub_ object id", () => {
  const lines: string[] = [];
  const error = mock.method(console, "error", (line: unknown) => {
    lines.push(String(line));
  });
  try {
    for (const objectId of ["in_synthetic", "not a sub_ id", 7])
      alertOnRetriesExhausted({
        error: { name: "SubscriptionNotReadyError" },
        event: {
          name: "inngest/function.failed",
          data: {
            event: {
              name: BILLING_SIGNAL_EVENT,
              data: { stripeEvent: { id: "evt_synthetic", data: { object: { id: objectId } } } },
            },
          },
        },
      });
  } finally {
    error.mock.restore();
  }
  assert.equal(lines.length, 3);
  assert.equal(
    lines.some((line) => line.includes("stripeSubscriptionId")),
    false,
  );
});

await test("a stamped native guest individual that never paid keeps main's quiet receipt", async () => {
  const h = guestIndividualHarness("incomplete", minute(15));
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait),
  );
  assert.deepEqual(result, { status: "skipped", reason: "never-paid-subscription" });
  assert.deepEqual(lines, [`[egghead-subscriptions] receipt=never-paid-subscription ${guestIds}`]);
});

await test("an unstamped customer CB owns, a real handed-over team, still takes the long wait and its alert", async () => {
  const h = guestIndividualHarness("active", minute(15), {});
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait),
  );
  assert.deepEqual(result, { status: "skipped", reason: "no-local-subscription" });
  assert.equal(h.waits.length, MAX_HANDED_OVER_ROW_WAITS);
  assert.deepEqual(
    lines.filter((line) => line.includes("alert=")),
    [`[egghead-subscriptions] alert=handed-over-row-wait-exhausted ${guestIds}`],
  );
});

const markerRead =
  (metadata: Record<string, string> | "deleted") => async (): Promise<CustomerMarkerRead> =>
    metadata === "deleted" ? { deleted: true } : { deleted: false, metadata };

await test("S5 retry: live ownership reads the timeline now, not at the event's time", async () => {
  const handedBack = {
    egghead_owner: "rails",
    egghead_owner_timeline: "rails@0;cb@100;rails@200",
    egghead_owner_generation: "3",
  };
  assert.equal(await createLiveCustomerOwnership(markerRead(handedBack))("cus_x", 150_000), true);
  assert.equal(await createLiveCustomerOwnership(markerRead(handedBack))("cus_x", 200_000), false);
  assert.equal(await createLiveCustomerOwnership(markerRead({}))("cus_x", 150_000), false);
  assert.equal(await createLiveCustomerOwnership(markerRead("deleted"))("cus_x", 150_000), false);
});

await test("S5 retry: a failed ownership read throws for Inngest to retry; it never acknowledges", async () => {
  const h = handedOverHarness({ ownsAt: () => true });
  h.deps.ownsCustomerNow = async () => {
    throw new Error("stripe unavailable");
  };
  const { result, lines } = await capturedErrors(() =>
    handleSubscriptionBillingEvent(updated(100), h.run, h.deps, undefined, h.wait).then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : "unknown"),
    ),
  );
  assert.equal(result, "stripe unavailable");
  assert.deepEqual(h.waits, []);
  assert.equal(
    lines.some((line) => line.includes("no-local-subscription")),
    false,
    "no receipt: the event is not acknowledged",
  );
});
