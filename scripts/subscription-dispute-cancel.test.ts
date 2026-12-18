import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";

import {
  handleSubscriptionBillingEvent,
  type StepRun,
  type SubscriptionBillingDeps,
} from "../apps/web/src/inngest/subscription-billing";
import { stripeSubscriptionGrantsAccess } from "../apps/web/src/subscriptions/access";
import {
  cancelDisputedSubscription,
  DISPUTE_CANCEL_PARAMS,
  type DisputeCancelStripe,
} from "../apps/web/src/subscriptions/dispute-cancel";
import type { RoutedEvent } from "../apps/web/src/subscriptions/ownership-seam";
import { normalizeStripeBillingSnapshot } from "../apps/web/src/subscriptions/stripe-billing";
import {
  BILLING_SIGNAL_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
} from "../apps/web/src/subscriptions/webhook-contract";

// Policy (Piston, 2026-12-18): CB cancels a disputed subscription it owns when the
// dispute's funds are withdrawn, matching Rails' `hard_cancel!`. Synthetic ids only.

process.env["EGGHEAD_RUNTIME"] = "local";
const SUB = "sub_synthetic";
const CUS = "cus_synthetic";
const DISPUTE = "dp_synthetic";
const EVENT = "evt_synthetic_dispute";

class FakeStripeError extends Error {
  readonly type = "StripeInvalidRequestError";
  constructor(readonly code: string) {
    super(`synthetic ${code}`);
    this.name = "StripeInvalidRequestError";
  }
}

/** A Stripe subscription that the cancel really changes. */
function fakeStripe(
  initial: string | null,
  opts: { cancelError?: Error; retrieveError?: Error } = {},
) {
  const state = { status: initial };
  const cancels: Array<{ id: string; params: unknown }> = [];
  const stripe: DisputeCancelStripe = {
    subscriptions: {
      retrieve: async (id) => {
        if (opts.retrieveError) throw opts.retrieveError;
        if (state.status === null) throw new FakeStripeError("resource_missing");
        return { id, status: state.status };
      },
      cancel: async (id, params) => {
        cancels.push({ id, params });
        if (opts.cancelError) throw opts.cancelError;
        state.status = "canceled";
        return { id, status: "canceled" };
      },
    },
  };
  return { stripe, state, cancels };
}

const routed = (owner: "rails" | "cb"): RoutedEvent => ({
  stamp: { eventId: EVENT, owner, basis: "customer_timeline", markerGeneration: 1, decidedAt: 1 },
  eventCreated: 1234,
  stripeCustomerId: CUS,
});

const signalEvent = (type: string, owner: "rails" | "cb" = "cb") => ({
  name: BILLING_SIGNAL_EVENT,
  data: {
    stripeEvent: { id: EVENT, created: 1234, data: { object: { id: SUB, customer: CUS } } },
    routing: routed(owner),
    signal: { type, objectId: DISPUTE },
  },
});

function harness(fake: ReturnType<typeof fakeStripe>, writes = () => true) {
  const steps: string[] = [];
  const reconciled: string[] = [];
  const memo = new Map<string, unknown>();
  // Inngest memoizes each completed step by name; a replay returns the stored output.
  const memoized: StepRun = async (name, work) => {
    steps.push(name);
    if (memo.has(name)) return memo.get(name);
    const output: unknown = JSON.parse(JSON.stringify(await work()));
    memo.set(name, output);
    return output;
  };
  const deps: SubscriptionBillingDeps = {
    now: () => 100_000,
    writesAllowed: writes,
    routeEvent: async () => {
      throw new Error("routed at receipt");
    },
    loadSnapshot: async (id, event) => {
      assert.equal(id, SUB);
      return normalizeStripeBillingSnapshot(
        {
          id: SUB,
          status: fake.state.status ?? "canceled",
          customer: CUS,
          items: { data: [{ current_period_end: 6000, quantity: 1 }] },
        },
        { ...event, createdAt: event.createdAt ?? 50, observedAt: 1000 },
      );
    },
    reconcile: async (snapshot) => {
      reconciled.push(snapshot.status);
      return { status: "applied", subscriptionId: "local-subscription", assignedSeats: 1 };
    },
    ownsCustomerNow: async () => true,
    cancelDisputedSubscription: (id) => cancelDisputedSubscription(fake.stripe, id),
  };
  return { deps, steps, reconciled, memoized, memo };
}

function captureLogs() {
  const info = mock.method(console, "info", () => {});
  const warn = mock.method(console, "warn", () => {});
  const error = mock.method(console, "error", () => {});
  const lines = () => info.mock.calls.map((call) => String(call.arguments[0]));
  return {
    lines,
    json: () =>
      lines()
        .filter((line) => line.startsWith("{"))
        .map((line): Record<string, unknown> => JSON.parse(line)),
    restore: () => {
      info.mock.restore();
      warn.mock.restore();
      error.mock.restore();
    },
  };
}

await test("1. CB-owned funds_withdrawn: one immediate cancel, one receipt, access ends", async () => {
  const fake = fakeStripe("active");
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const result = await handleSubscriptionBillingEvent(
      signalEvent("charge.dispute.funds_withdrawn"),
      h.memoized,
      h.deps,
    );
    assert.equal(result.status, "applied");
    assert.deepEqual(fake.cancels, [{ id: SUB, params: { prorate: false, invoice_now: false } }]);
    assert.deepEqual(DISPUTE_CANCEL_PARAMS, { prorate: false, invoice_now: false });
    assert.deepEqual(h.steps, [
      "cancel disputed subscription",
      "load current subscription billing",
      "reconcile subscription",
    ]);
    // The reconcile reads the terminal status, which grants nothing.
    assert.deepEqual(h.reconciled, ["canceled"]);
    assert.equal(stripeSubscriptionGrantsAccess("canceled"), false);
    const receipts = logs.lines().filter((line) => line.includes("receipt=dispute-cancel"));
    assert.equal(receipts.length, 1);
    assert.deepEqual(logs.json(), [
      {
        event: "subscription.dispute_cancelled",
        stripe_event_id: EVENT,
        dispute_id: DISPUTE,
        stripe_subscription_id: SUB,
        stripe_customer_id: CUS,
        outcome: "cancelled",
      },
    ]);
  } finally {
    logs.restore();
  }
});

await test("2. replay or retry never cancels twice", async () => {
  const fake = fakeStripe("active");
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const event = signalEvent("charge.dispute.funds_withdrawn");
    await handleSubscriptionBillingEvent(event, h.memoized, h.deps);
    // An Inngest replay: the memoized step answers.
    await handleSubscriptionBillingEvent(event, h.memoized, h.deps);
    assert.equal(fake.cancels.length, 1);
    // A fresh run of the same event (no memo): the status read stops it.
    const fresh = harness(fake);
    await handleSubscriptionBillingEvent(event, fresh.memoized, fresh.deps);
    assert.equal(fake.cancels.length, 1);
    assert.deepEqual(
      logs.json().map((line) => line["event"]),
      ["subscription.dispute_cancelled", "subscription.dispute_already_canceled"],
    );
  } finally {
    logs.restore();
  }
});

await test("3. already canceled or missing: done without throwing, and the receipt says so", async () => {
  assert.deepEqual(
    await Promise.all(
      ["canceled", "incomplete_expired"].map((status) =>
        cancelDisputedSubscription(fakeStripe(status).stripe, SUB),
      ),
    ),
    ["already-canceled", "already-canceled"],
  );
  assert.equal(await cancelDisputedSubscription(fakeStripe(null).stripe, SUB), "missing");
  // A cancel that races another cancel re-reads, and Stripe says it is canceled.
  const raced = fakeStripe("active", { cancelError: new FakeStripeError("subscription_canceled") });
  raced.stripe.subscriptions.cancel = async (id, params) => {
    raced.cancels.push({ id, params });
    raced.state.status = "canceled";
    throw new FakeStripeError("invalid_request");
  };
  assert.equal(await cancelDisputedSubscription(raced.stripe, SUB), "already-canceled");
  const gone = fakeStripe("active", { cancelError: new FakeStripeError("resource_missing") });
  assert.equal(await cancelDisputedSubscription(gone.stripe, SUB), "missing");

  const logs = captureLogs();
  try {
    const already = harness(fakeStripe("canceled"));
    const result = await handleSubscriptionBillingEvent(
      signalEvent("charge.dispute.funds_withdrawn"),
      already.memoized,
      already.deps,
    );
    assert.equal(result.status, "applied");
    const missing = harness(fakeStripe(null));
    assert.deepEqual(
      await handleSubscriptionBillingEvent(
        signalEvent("charge.dispute.funds_withdrawn"),
        missing.memoized,
        missing.deps,
      ),
      { status: "skipped", reason: "dispute-subscription-missing" },
    );
    assert.deepEqual(missing.steps, ["cancel disputed subscription"]);
    assert.deepEqual(
      logs.json().map((line) => [line["event"], line["outcome"], line["dispute_id"]]),
      [
        ["subscription.dispute_already_canceled", "already-canceled", DISPUTE],
        ["subscription.dispute_already_canceled", "missing", DISPUTE],
      ],
    );
    assert.equal(logs.lines().filter((line) => line.includes("receipt=dispute-cancel")).length, 2);
  } finally {
    logs.restore();
  }
});

await test("4. a Rails-owned customer's dispute is skipped without a cancel", async () => {
  const fake = fakeStripe("active");
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const result = await handleSubscriptionBillingEvent(
      signalEvent("charge.dispute.funds_withdrawn", "rails"),
      h.memoized,
      h.deps,
    );
    assert.deepEqual(result, { status: "not-owner", owner: "rails" });
    assert.deepEqual(fake.cancels, []);
    assert.deepEqual(h.steps, []);
  } finally {
    logs.restore();
  }
});

for (const type of [
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_reinstated",
  "charge.refunded",
]) {
  void test(`5. ${type} never cancels`, async () => {
    const fake = fakeStripe("active");
    const h = harness(fake);
    const logs = captureLogs();
    try {
      await handleSubscriptionBillingEvent(signalEvent(type), h.memoized, h.deps);
      assert.deepEqual(fake.cancels, []);
      assert.ok(!h.steps.includes("cancel disputed subscription"));
      assert.deepEqual(h.reconciled, ["active"]);
      assert.deepEqual(logs.json(), []);
    } finally {
      logs.restore();
    }
  });
}

await test("6. a dispute on a one-off charge names no subscription, so nothing is published", async () => {
  const { dispatchBillingSignal } = await import("../apps/web/src/subscriptions/webhook");
  const published: unknown[] = [];
  const logs = captureLogs();
  try {
    const outcome = await dispatchBillingSignal(
      {},
      {
        resolve: async () => ({
          eventId: EVENT,
          created: 1234,
          type: "charge.dispute.funds_withdrawn",
          objectId: DISPUTE,
          stripeCustomerId: CUS,
          stripeSubscriptionId: null,
        }),
        route: async () => routed("cb"),
        publish: async (event) => {
          published.push(event);
        },
      },
    );
    assert.equal(outcome, "unmatched");
    assert.deepEqual(published, []);
  } finally {
    logs.restore();
  }
});

await test("6b. the published signal carries the dispute id to the handler", async () => {
  const { dispatchBillingSignal } = await import("../apps/web/src/subscriptions/webhook");
  const published: Array<{ data: { signal: { objectId: string } } }> = [];
  const logs = captureLogs();
  try {
    await dispatchBillingSignal(
      {},
      {
        resolve: async () => ({
          eventId: EVENT,
          created: 1234,
          type: "charge.dispute.funds_withdrawn",
          objectId: DISPUTE,
          stripeCustomerId: CUS,
          stripeSubscriptionId: SUB,
        }),
        route: async () => routed("cb"),
        publish: async (event) => {
          published.push(event);
        },
      },
    );
    assert.equal(published[0]?.data.signal.objectId, DISPUTE);
  } finally {
    logs.restore();
  }
});

const outage = () => new FakeStripeError("api_connection_error");
for (const [where, options] of [
  ["cancel", { cancelError: outage() }],
  ["status read", { retrieveError: outage() }],
] as const) {
  void test(`7. any other Stripe error on the ${where} throws so the step retries`, async () => {
    const h = harness(fakeStripe("active", options));
    const logs = captureLogs();
    try {
      await assert.rejects(
        handleSubscriptionBillingEvent(
          signalEvent("charge.dispute.funds_withdrawn"),
          h.memoized,
          h.deps,
        ),
        { code: "api_connection_error" },
      );
      assert.equal(
        h.memo.has("cancel disputed subscription"),
        false,
        "the failed step is not stored",
      );
      assert.deepEqual(logs.json(), []);
      assert.deepEqual(h.reconciled, []);
    } finally {
      logs.restore();
    }
  });
}

await test("8. writes not allowed: skipped, no cancel", async () => {
  const fake = fakeStripe("active");
  const logs = captureLogs();
  try {
    const blocked = harness(fake, () => false);
    assert.deepEqual(
      await handleSubscriptionBillingEvent(
        signalEvent("charge.dispute.funds_withdrawn"),
        blocked.memoized,
        blocked.deps,
      ),
      { status: "skipped", reason: "writes-blocked" },
    );
    // The gate is read again inside the step, so a block landing after the
    // first check still stops the cancel.
    let reads = 0;
    const late = harness(fake, () => ++reads === 1);
    assert.deepEqual(
      await handleSubscriptionBillingEvent(
        signalEvent("charge.dispute.funds_withdrawn"),
        late.memoized,
        late.deps,
      ),
      { status: "skipped", reason: "writes-blocked" },
    );
    assert.deepEqual(fake.cancels, []);
    assert.deepEqual(logs.json(), []);
  } finally {
    logs.restore();
  }
});

await test("9. no email: neither the cancel nor the resulting deletion sends mail", async () => {
  const fake = fakeStripe("active");
  const h = harness(fake);
  const fetches = mock.method(globalThis, "fetch", async () => {
    throw new Error("No network call expected");
  });
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(
      signalEvent("charge.dispute.funds_withdrawn"),
      h.memoized,
      h.deps,
    );
    // Stripe's `customer.subscription.deleted` for the cancel, routed at receipt.
    const deleted = harness(fake);
    const result = await handleSubscriptionBillingEvent(
      {
        name: SUBSCRIPTION_DELETED_EVENT,
        data: {
          stripeEvent: {
            id: "evt_synthetic_deleted",
            created: 1300,
            data: { object: { id: SUB } },
          },
          routing: routed("cb"),
        },
      },
      deleted.memoized,
      deleted.deps,
    );
    assert.equal(result.status, "applied");
    assert.deepEqual(deleted.reconciled, ["canceled"]);
    assert.equal(fetches.mock.callCount(), 0);
  } finally {
    logs.restore();
    fetches.mock.restore();
  }
  // No mail transport is reachable from the cancel or the billing handler.
  for (const file of [
    "apps/web/src/subscriptions/dispute-cancel.ts",
    "apps/web/src/inngest/subscription-billing.ts",
  ]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(
      source,
      /email-delivery|renewal\/delivery|postmark|sendEmail|email-templates/i,
      file,
    );
  }
});
