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
  disputeCancelPlan,
  disputeIdOf,
  type DisputeCancelStripe,
} from "../apps/web/src/subscriptions/dispute-cancel";
import type { RoutedEvent } from "../apps/web/src/subscriptions/ownership-seam";
import { normalizeStripeBillingSnapshot } from "../apps/web/src/subscriptions/stripe-billing";
import {
  BILLING_SIGNAL_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
} from "../apps/web/src/subscriptions/webhook-contract";

// Policy (Piston, 2026-12-18): on a CB-owned `charge.dispute.funds_withdrawn`, CB
// cancels matching hard_cancel! (all live subscriptions on the customer).
// Synthetic ids only.

process.env["EGGHEAD_RUNTIME"] = "local";
const SUB = "sub_synthetic_disputed";
const SUB_2 = "sub_synthetic_second";
const SUB_OTHER_SITE = "sub_synthetic_other_site";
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

type FakeSubscription = { status: string; egghead: boolean };

/** A Stripe customer whose subscriptions the cancel really changes. */
function fakeStripe(
  subscriptions: Record<string, FakeSubscription>,
  opts: { cancelError?: Error; retrieveError?: Error } = {},
) {
  const state = new Map(Object.entries(subscriptions));
  const cancels: Array<{ id: string; params: unknown }> = [];
  const eventReads: string[] = [];
  const stripe: DisputeCancelStripe = {
    subscriptions: {
      retrieve: async (id) => {
        if (opts.retrieveError) throw opts.retrieveError;
        const found = state.get(id);
        if (!found) throw new FakeStripeError("resource_missing");
        return { id, status: found.status };
      },
      cancel: async (id, params) => {
        cancels.push({ id, params });
        if (opts.cancelError) throw opts.cancelError;
        const found = state.get(id);
        if (!found) throw new FakeStripeError("resource_missing");
        found.status = "canceled";
        return { id, status: "canceled" };
      },
      list: async function* (params) {
        assert.deepEqual(params, { customer: CUS, status: "all", limit: 100 });
        for (const [id, found] of state) yield { id, status: found.status, customer: CUS };
      },
    },
    events: {
      retrieve: async (id) => {
        eventReads.push(id);
        return { id, type: "charge.dispute.funds_withdrawn", data: { object: { id: DISPUTE } } };
      },
    },
  };
  const isEgghead = async (raw: unknown) => {
    const id = typeof raw === "object" && raw !== null ? Reflect.get(raw, "id") : undefined;
    return typeof id === "string" && state.get(id)?.egghead === true;
  };
  return { stripe, state, cancels, eventReads, isEgghead };
}
type Fake = ReturnType<typeof fakeStripe>;
const live = (egghead = true): FakeSubscription => ({ status: "active", egghead });
const gone = (): FakeSubscription => ({ status: "canceled", egghead: true });

const routed = (owner: "rails" | "cb"): RoutedEvent => ({
  stamp: { eventId: EVENT, owner, basis: "customer_timeline", markerGeneration: 1, decidedAt: 1 },
  eventCreated: 1234,
  stripeCustomerId: CUS,
});

const signalEvent = (
  type: string,
  owner: "rails" | "cb" = "cb",
  objectId: string | null = DISPUTE,
) => ({
  name: BILLING_SIGNAL_EVENT,
  data: {
    stripeEvent: { id: EVENT, created: 1234, data: { object: { id: SUB, customer: CUS } } },
    routing: routed(owner),
    signal: objectId === null ? { type } : { type, objectId },
  },
});
const withdrawn = () => signalEvent("charge.dispute.funds_withdrawn");

function harness(fake: Fake, writes = () => true) {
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
          status: fake.state.get(SUB)?.status ?? "canceled",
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
    planDisputeCancel: async (input) => ({
      disputeId: await disputeIdOf(fake.stripe, input),
      ...(await disputeCancelPlan(fake.stripe, input, fake.isEgghead)),
    }),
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
    receipts: () => lines().filter((line) => line.includes("receipt=dispute-cancel ")),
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
  const fake = fakeStripe({ [SUB]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const result = await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.equal(result.status, "applied");
    assert.deepEqual(fake.cancels, [{ id: SUB, params: { prorate: false, invoice_now: false } }]);
    assert.deepEqual(DISPUTE_CANCEL_PARAMS, { prorate: false, invoice_now: false });
    assert.deepEqual(h.steps, [
      "plan dispute cancel",
      `cancel disputed subscription ${SUB}`,
      "load current subscription billing",
      "reconcile subscription",
    ]);
    // The reconcile reads the terminal status, which grants nothing.
    assert.deepEqual(h.reconciled, ["canceled"]);
    assert.equal(stripeSubscriptionGrantsAccess("canceled"), false);
    assert.equal(logs.receipts().length, 1);
    const lines = logs.json();
    assert.deepEqual(lines, [
      {
        event: "subscription.dispute_cancelled",
        stripe_event_id: EVENT,
        dispute_id: DISPUTE,
        stripe_subscription_id: SUB,
        stripe_customer_id: CUS,
        outcome: "cancelled",
      },
    ]);
    assert.equal(typeof lines[0]?.["dispute_id"], "string");
    assert.deepEqual(fake.eventReads, [], "the signal carried the dispute id");
  } finally {
    logs.restore();
  }
});

await test("1b. a signal without objectId reads the dispute id from the Stripe event, never null", async () => {
  const fake = fakeStripe({ [SUB]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const event = signalEvent("charge.dispute.funds_withdrawn", "cb", null);
    await handleSubscriptionBillingEvent(event, h.memoized, h.deps);
    assert.deepEqual(fake.eventReads, [EVENT]);
    const [line] = logs.json();
    assert.equal(line?.["dispute_id"], DISPUTE);
    assert.notEqual(line?.["dispute_id"], null);
    assert.notEqual(line?.["dispute_id"], SUB, "the signal's own object is the subscription");
  } finally {
    logs.restore();
  }
});

await test("2. replay or retry never cancels twice", async () => {
  const fake = fakeStripe({ [SUB]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    // An Inngest replay: the memoized steps answer.
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.equal(fake.cancels.length, 1);
    // A fresh run of the same event (no memo): the status read stops it.
    const fresh = harness(fake);
    await handleSubscriptionBillingEvent(withdrawn(), fresh.memoized, fresh.deps);
    assert.equal(fake.cancels.length, 1);
    assert.deepEqual(
      logs.json().map((line) => line["event"]),
      ["subscription.dispute_cancelled", "subscription.dispute_already_canceled"],
    );
  } finally {
    logs.restore();
  }
});

await test("2b. re-subscribed: the disputed subscription is already canceled, the current one is cancelled", async () => {
  const fake = fakeStripe({ [SUB]: gone(), [SUB_2]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB_2],
    );
    assert.equal(fake.state.get(SUB_2)?.status, "canceled");
    assert.deepEqual(
      logs
        .json()
        .map((line) => [line["stripe_subscription_id"], line["outcome"], line["dispute_id"]]),
      [
        [SUB, "already-canceled", DISPUTE],
        [SUB_2, "cancelled", DISPUTE],
      ],
    );
    assert.equal(logs.receipts().length, 2);
  } finally {
    logs.restore();
  }
});

await test("2c. two live plans: both cancelled, each in its own step", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB, SUB_2],
    );
    assert.ok(h.steps.includes(`cancel disputed subscription ${SUB}`));
    assert.ok(h.steps.includes(`cancel disputed subscription ${SUB_2}`));
    assert.deepEqual(
      logs.json().map((line) => [line["stripe_subscription_id"], line["outcome"]]),
      [
        [SUB, "cancelled"],
        [SUB_2, "cancelled"],
      ],
    );
    // A replay of the multi-subscription run cancels nothing again.
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    const fresh = harness(fake);
    await handleSubscriptionBillingEvent(withdrawn(), fresh.memoized, fresh.deps);
    assert.equal(fake.cancels.length, 2);
  } finally {
    logs.restore();
  }
});

await test("2d. another site's live subscription on the same customer is never touched", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_OTHER_SITE]: live(false) });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB],
    );
    assert.equal(fake.state.get(SUB_OTHER_SITE)?.status, "active");
    assert.ok(logs.lines().some((line) => line.includes("receipt=dispute-cancel-foreign-skipped")));
  } finally {
    logs.restore();
  }
});

await test("3. already canceled or missing: done without throwing, and the receipt says so", async () => {
  assert.deepEqual(
    await Promise.all(
      ["canceled", "incomplete_expired"].map((status) =>
        cancelDisputedSubscription(fakeStripe({ [SUB]: { status, egghead: true } }).stripe, SUB),
      ),
    ),
    ["already-canceled", "already-canceled"],
  );
  assert.equal(await cancelDisputedSubscription(fakeStripe({}).stripe, SUB), "missing");
  // A cancel that races another cancel re-reads, and Stripe says it is canceled.
  const raced = fakeStripe({ [SUB]: live() });
  raced.stripe.subscriptions.cancel = async (id, params) => {
    raced.cancels.push({ id, params });
    const found = raced.state.get(id);
    if (found) found.status = "canceled";
    throw new FakeStripeError("invalid_request");
  };
  assert.equal(await cancelDisputedSubscription(raced.stripe, SUB), "already-canceled");
  const vanished = fakeStripe(
    { [SUB]: live() },
    { cancelError: new FakeStripeError("resource_missing") },
  );
  assert.equal(await cancelDisputedSubscription(vanished.stripe, SUB), "missing");

  const logs = captureLogs();
  try {
    const already = harness(fakeStripe({ [SUB]: gone() }));
    const result = await handleSubscriptionBillingEvent(
      withdrawn(),
      already.memoized,
      already.deps,
    );
    assert.equal(result.status, "applied");
    const missing = harness(fakeStripe({}));
    assert.deepEqual(
      await handleSubscriptionBillingEvent(withdrawn(), missing.memoized, missing.deps),
      { status: "skipped", reason: "dispute-subscription-missing" },
    );
    assert.deepEqual(missing.steps, ["plan dispute cancel", `cancel disputed subscription ${SUB}`]);
    assert.deepEqual(
      logs.json().map((line) => [line["event"], line["outcome"], line["dispute_id"]]),
      [
        ["subscription.dispute_already_canceled", "already-canceled", DISPUTE],
        ["subscription.dispute_already_canceled", "missing", DISPUTE],
      ],
    );
    assert.equal(logs.receipts().length, 2);
  } finally {
    logs.restore();
  }
});

await test("4. a Rails-owned customer's dispute is skipped without a cancel", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live() });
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
    const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live() });
    const h = harness(fake);
    const logs = captureLogs();
    try {
      await handleSubscriptionBillingEvent(signalEvent(type), h.memoized, h.deps);
      assert.deepEqual(fake.cancels, []);
      assert.ok(!h.steps.includes("plan dispute cancel"));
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
    const h = harness(fakeStripe({ [SUB]: live() }, options));
    const logs = captureLogs();
    try {
      await assert.rejects(handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps), {
        code: "api_connection_error",
      });
      assert.equal(
        h.memo.has(`cancel disputed subscription ${SUB}`),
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
  const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live() });
  const logs = captureLogs();
  try {
    const blocked = harness(fake, () => false);
    assert.deepEqual(
      await handleSubscriptionBillingEvent(withdrawn(), blocked.memoized, blocked.deps),
      { status: "skipped", reason: "writes-blocked" },
    );
    // The gate is read again inside every step, so a block landing after the
    // first check, or after the plan, still stops each cancel.
    const lateBlock = (open: number) => {
      let reads = 0;
      const late = harness(fake, () => ++reads <= open);
      return handleSubscriptionBillingEvent(withdrawn(), late.memoized, late.deps);
    };
    assert.deepEqual(await lateBlock(1), { status: "skipped", reason: "writes-blocked" });
    assert.deepEqual(await lateBlock(2), { status: "skipped", reason: "writes-blocked" });
    assert.deepEqual(fake.cancels, []);
    assert.deepEqual(logs.json(), []);
  } finally {
    logs.restore();
  }
});

await test("9. no email: neither the cancel nor the resulting deletion sends mail", async () => {
  const fake = fakeStripe({ [SUB]: live() });
  const h = harness(fake);
  const fetches = mock.method(globalThis, "fetch", async () => {
    throw new Error("No network call expected");
  });
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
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
