import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";

import {
  alertOnRetriesExhausted,
  handleSubscriptionBillingEvent,
  type StepRun,
  type SubscriptionBillingDeps,
} from "../apps/web/src/inngest/subscription-billing";
import { stripeSubscriptionGrantsAccess } from "../apps/web/src/subscriptions/access";
import { FixedMessageError, SubscriptionDataError } from "../apps/web/src/subscriptions/alerts";
import {
  cancelDisputedSubscription,
  classifyTenantCheck,
  DISPUTE_MONEY_RETURNED,
  DISPUTE_WRITES_BLOCKED,
  disputeCancelPlan,
  disputeIdOf,
  type AskBuilderToEnd,
  type DisputeCancelStripe,
} from "../apps/web/src/subscriptions/dispute-cancel";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";
import type { RoutedEvent } from "../apps/web/src/subscriptions/ownership-seam";
import { normalizeStripeBillingSnapshot } from "../apps/web/src/subscriptions/stripe-billing";
import {
  BILLING_SIGNAL_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
} from "../apps/web/src/subscriptions/webhook-contract";

// Policy (Piston, 2026-12-18): on `charge.dispute.funds_withdrawn`, CB
// cancels matching hard_cancel! (all live subscriptions on the customer). Web finds
// the plans and builder ends them (apps/builder-egghead/test/content/dispute-cancel.test.ts).
// Synthetic ids only.

process.env["EGGHEAD_RUNTIME"] = "local";
const SUB = "sub_synthetic_disputed";
const SUB_2 = "sub_synthetic_second";
const SUB_OTHER_SITE = "sub_synthetic_other_site";
const SUB_UNRESOLVED = "sub_synthetic_unresolved";
const CUS = "cus_synthetic";
const DISPUTE = "dp_synthetic";
const EVENT = "evt_synthetic_dispute";
const DISPUTE_NOT_ENDED =
  "A plan wasn't ended after a dispute. First check in Stripe that the disputed payment was for egghead and that the money is still gone. Then follow the dispute steps in CHECKOUT.md for all the customer's egghead plans, except ones bought after the money was taken.";

class FakeStripeError extends Error {
  readonly type = "StripeInvalidRequestError";
  constructor(
    readonly code: string,
    readonly statusCode = 400,
  ) {
    super(`synthetic ${code}`);
    this.name = "StripeInvalidRequestError";
  }
}

/** What the Stripe SDK throws when it never reaches Stripe: no status code. */
class FakeConnectionError extends Error {
  readonly type = "StripeConnectionError";
  readonly code = "connection_error";
  constructor() {
    super("synthetic connection error");
    this.name = "StripeConnectionError";
  }
}

type Tenant = "egghead" | "foreign" | "unresolved" | "transient" | "stripe-4xx";
type FakeSubscription = { status: string; tenant: Tenant };

/** A Stripe customer whose subscriptions the cancel really changes. */
function fakeStripe(
  subscriptions: Record<string, FakeSubscription>,
  opts: {
    /** What builder does instead of ending the plan. */
    builder?: AskBuilderToEnd;
    retrieveError?: Error;
    event?: () => Promise<unknown>;
    /** Raw list items Stripe returns beside the well-formed subscriptions. */
    extraListItems?: unknown[];
    /** Thrown by the list after its first page, so a partial page was seen. */
    listError?: Error;
    /** A retrieve that answers with this id instead of the requested one. */
    retrieveAnswersAs?: string;
  } = {},
) {
  const state = new Map(Object.entries(subscriptions));
  const cancels: Array<{ id: string; disputeId: string; customerId: string }> = [];
  const eventReads: string[] = [];
  const stripe: DisputeCancelStripe = {
    subscriptions: {
      retrieve: async (id) => {
        if (opts.retrieveError) throw opts.retrieveError;
        const found = state.get(id);
        if (!found) throw new FakeStripeError("resource_missing");
        return { id: opts.retrieveAnswersAs ?? id, status: found.status };
      },
      list: async function* (params) {
        assert.deepEqual(params, { customer: CUS, status: "all", limit: 100 });
        for (const [id, found] of state) yield { id, status: found.status, customer: CUS };
        for (const raw of opts.extraListItems ?? []) yield raw;
        if (opts.listError) throw opts.listError;
      },
    },
    events: {
      retrieve: async (id) => {
        eventReads.push(id);
        if (opts.event) return opts.event();
        return { id, type: "charge.dispute.funds_withdrawn", data: { object: { id: DISPUTE } } };
      },
    },
  };
  /** Builder's half: ends a plan that runs. */
  const askBuilder: AskBuilderToEnd = async (input) => {
    const { subscriptionId: id, ...rest } = input;
    cancels.push({ id, ...rest });
    if (opts.builder) return opts.builder(input);
    const found = state.get(id);
    // Builder refuses a plan it can't find.
    if (!found) throw new FixedMessageError("Membership payments are unavailable");
    if (found.status === "canceled") return "already-canceled";
    found.status = "canceled";
    return "cancelled";
  };
  // The real classifier over a fake tenant check that throws what the real one throws.
  const classify = (raw: unknown) =>
    classifyTenantCheck(async () => {
      const id = typeof raw === "object" && raw !== null ? Reflect.get(raw, "id") : undefined;
      const tenant = typeof id === "string" ? state.get(id)?.tenant : undefined;
      if (tenant === "foreign") throw new SubscriptionDataError("not-egghead", "synthetic");
      if (tenant === "unresolved")
        throw new SubscriptionDataError("customer-mismatch", "synthetic");
      if (tenant === "transient") throw new FakeConnectionError();
      if (tenant === "stripe-4xx") throw new FakeStripeError("resource_missing", 404);
    });
  return { stripe, askBuilder, state, cancels, eventReads, classify };
}
type Fake = ReturnType<typeof fakeStripe>;
const live = (tenant: Tenant = "egghead"): FakeSubscription => ({ status: "active", tenant });
const gone = (): FakeSubscription => ({ status: "canceled", tenant: "egghead" });

const routed = (owner: "rails" | "cb", stripeCustomerId: string | null = CUS): RoutedEvent => ({
  stamp: { eventId: EVENT, owner, basis: "customer_timeline", markerGeneration: 1, decidedAt: 1 },
  eventCreated: 1234,
  stripeCustomerId,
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
    cancelDisputedSubscription: (request) =>
      cancelDisputedSubscription(fake.stripe, request, fake.askBuilder),
    planDisputeCancel: async (input) => ({
      disputeId: await disputeIdOf(fake.stripe, input),
      ...(await disputeCancelPlan(fake.stripe, input, fake.classify)),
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
    all: () =>
      [info, warn, error].flatMap((spy) => spy.mock.calls.map((call) => String(call.arguments[0]))),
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
    assert.deepEqual(fake.cancels, [{ id: SUB, disputeId: DISPUTE, customerId: CUS }]);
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
        owner: "cb",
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
  const fake = fakeStripe({ [SUB]: live(), [SUB_OTHER_SITE]: live("foreign") });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB],
    );
    assert.equal(fake.state.get(SUB_OTHER_SITE)?.status, "active");
    const skipped = logs
      .lines()
      .find((line) => line.includes("receipt=dispute-cancel-siblings-skipped"));
    assert.ok(skipped?.includes(`"foreign":"${SUB_OTHER_SITE}"`), skipped);
  } finally {
    logs.restore();
  }
});

await test("1c. a dispute id that can't be trusted is unresolved: builder can't prove anything, so a person looks", async () => {
  const cases: Array<[string, () => Promise<unknown>, string | null]> = [
    // Stripe keeps events for 30 days; an old replay's read fails.
    ["fallback 404", async () => Promise.reject(new FakeStripeError("resource_missing")), null],
    [
      "fallback is not a dispute event",
      async () => ({
        id: EVENT,
        type: "charge.refunded",
        data: { object: { id: "ch_synthetic" } },
      }),
      null,
    ],
    [
      "fallback is another dispute event type",
      async () => ({ id: EVENT, type: "charge.dispute.closed", data: { object: { id: DISPUTE } } }),
      null,
    ],
    [
      "fallback event has a non-dispute id",
      async () => ({
        id: EVENT,
        type: "charge.dispute.funds_withdrawn",
        data: { object: { id: "ch_synthetic" } },
      }),
      null,
    ],
    ["objectId without a dispute prefix", async () => Promise.reject(new Error("unread")), "sub_x"],
  ];
  const results = await Promise.all(
    cases.map(async ([name, event, objectId]) => {
      const fake = fakeStripe({ [SUB]: live() }, { event });
      const id = await disputeIdOf(fake.stripe, {
        stripeEventId: EVENT,
        objectId: objectId ?? undefined,
      });
      return [name, id, fake.eventReads.length] as const;
    }),
  );
  assert.deepEqual(
    results,
    cases.map(([name]) => [name, "unresolved", 1]),
  );
  // A `du_` (early fraud warning) id is a dispute id too.
  assert.equal(
    await disputeIdOf(fakeStripe({}).stripe, { stripeEventId: EVENT, objectId: "du_synthetic" }),
    "du_synthetic",
  );

  const fake = fakeStripe(
    { [SUB]: live() },
    { event: async () => Promise.reject(new FakeStripeError("resource_missing")) },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const event = signalEvent("charge.dispute.funds_withdrawn", "cb", null);
    await assert.rejects(handleSubscriptionBillingEvent(event, h.memoized, h.deps), {
      message: DISPUTE_NOT_ENDED,
    });
    assert.deepEqual(fake.cancels, []);
    assert.deepEqual(logs.receipts(), []);
    assert.ok(logs.all().some((line) => line.includes(`"disputeId":"unresolved"`)));
  } finally {
    logs.restore();
  }
});

await test("2e. a sibling's deterministic tenant error never blocks the disputed cancel", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live(), [SUB_UNRESOLVED]: live("unresolved") });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    assert.equal(
      (await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps)).status,
      "applied",
    );
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB, SUB_2],
    );
    assert.equal(fake.state.get(SUB_UNRESOLVED)?.status, "active");
    const skipped = logs
      .all()
      .find((line) => line.includes("alert=dispute-cancel-siblings-skipped"));
    assert.ok(skipped?.includes(`"unresolved":"${SUB_UNRESOLVED}"`), skipped);
    assert.ok(skipped?.includes(`"foreign":""`), skipped);
  } finally {
    logs.restore();
  }
});

await test("2e2. a Stripe 4xx on a sibling's tenant read is unresolved; the disputed cancel goes ahead", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_UNRESOLVED]: live("stripe-4xx") });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB],
    );
    assert.equal(fake.state.get(SUB_UNRESOLVED)?.status, "active");
    assert.ok(
      logs
        .all()
        .some(
          (line) =>
            line.includes("alert=dispute-cancel-siblings-skipped") &&
            line.includes(`"unresolved":"${SUB_UNRESOLVED}"`),
        ),
    );
  } finally {
    logs.restore();
  }
});

/** The verdict on a tenant check that throws `error`, or `retry` when it rethrows. */
async function verdictOnThrow(error: unknown) {
  try {
    return await classifyTenantCheck(async () => {
      throw error;
    });
  } catch {
    return "retry" as const;
  }
}

await test("2e3. only known-transient errors retry; everything else is unresolved", async () => {
  const timeout = Object.assign(new Error("synthetic"), { code: "ETIMEDOUT" });
  const aborted = Object.assign(new Error("synthetic"), { name: "AbortError" });
  const api = Object.assign(new Error("synthetic"), { type: "StripeAPIError" });
  const rate = Object.assign(new Error("synthetic"), { type: "StripeRateLimitError" });
  assert.deepEqual(
    await Promise.all(
      [
        new FakeConnectionError(),
        api,
        rate,
        new FakeStripeError("server", 503),
        new FakeStripeError("rate_limit", 429),
        timeout,
        aborted,
        new FakeStripeError("lock_timeout", 409),
        // undici: the timeout code sits on `cause`, not on the TypeError.
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("synthetic"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
        }),
      ].map(verdictOnThrow),
    ),
    ["retry", "retry", "retry", "retry", "retry", "retry", "retry", "retry", "retry"],
  );
  assert.deepEqual(
    await Promise.all(
      [
        new FakeStripeError("resource_missing", 404),
        new FakeStripeError("invalid_request", 400),
        new TypeError("synthetic"),
        new FixedMessageError("synthetic"),
        new SubscriptionDataError("customer-mismatch", "synthetic"),
        new Error("synthetic"),
      ].map(verdictOnThrow),
    ),
    ["unresolved", "unresolved", "unresolved", "unresolved", "unresolved", "unresolved"],
  );
  assert.equal(
    await verdictOnThrow(new SubscriptionDataError("not-egghead", "synthetic")),
    "foreign",
  );
});

await test("2f. a transient error on a tenant check retries the plan and cancels nothing", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live("transient") });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await assert.rejects(handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps), {
      message: DISPUTE_NOT_ENDED,
    });
    assert.deepEqual(fake.cancels, []);
    assert.equal(h.memo.has("plan dispute cancel"), false);
  } finally {
    logs.restore();
  }
});

await test("2g. a foreign disputed subscription cancels nothing, egghead siblings included", async () => {
  const fake = fakeStripe({ [SUB]: live("foreign"), [SUB_2]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const result = await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(fake.cancels, []);
    assert.equal(fake.state.get(SUB)?.status, "active");
    assert.equal(fake.state.get(SUB_2)?.status, "active");
    assert.ok(
      logs.lines().some((line) => line.includes("receipt=dispute-cancel-foreign-disputed")),
    );
    assert.deepEqual(logs.json(), []);
    // The signal then takes its ordinary path for the disputed subscription.
    assert.equal(result.status, "applied");
    assert.deepEqual(h.reconciled, ["active"]);
  } finally {
    logs.restore();
  }
});

await test("2h. an unresolved disputed subscription cancels nothing; the alert names the siblings left", async () => {
  const fake = fakeStripe({ [SUB]: live("unresolved"), [SUB_2]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(fake.cancels, []);
    assert.equal(fake.state.get(SUB)?.status, "active");
    assert.equal(fake.state.get(SUB_2)?.status, "active");
    const alert = logs
      .all()
      .find((line) => line.includes("alert=dispute-cancel-disputed-unresolved"));
    assert.ok(alert?.includes(`"eggheadSiblingsLeft":"${SUB_2}"`), alert);
  } finally {
    logs.restore();
  }
});

await test("2i. no customer on the routed event: only the disputed subscription is considered, and a person looks", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live() });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const event = signalEvent("charge.dispute.funds_withdrawn");
    await assert.rejects(
      handleSubscriptionBillingEvent(
        { ...event, data: { ...event.data, routing: routed("cb", null) } },
        h.memoized,
        h.deps,
      ),
      { message: DISPUTE_NOT_ENDED },
    );
    assert.deepEqual(fake.cancels, []);
    const note = logs.lines().find((line) => line.includes("receipt=dispute-cancel-no-customer"));
    assert.ok(note?.includes("disputed subscription only"), note);
  } finally {
    logs.restore();
  }
});

await test("2j. malformed list items are unresolved, never a throw out of the plan", async () => {
  const fake = fakeStripe(
    { [SUB]: live() },
    { extraListItems: [{ id: SUB_UNRESOLVED, status: 7 }, { object: "subscription" }] },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB],
    );
    const alert = logs.all().find((line) => line.includes("alert=dispute-cancel-siblings-skipped"));
    assert.ok(alert?.includes(`"unresolved":"${SUB_UNRESOLVED}"`), alert);
    assert.ok(alert?.includes(`"unresolvedUnnamed":1`), alert);
  } finally {
    logs.restore();
  }
  // A malformed disputed subscription is unresolved too: nothing is cancelled.
  const disputedBad = fakeStripe(
    { [SUB_2]: live() },
    { extraListItems: [{ id: SUB, status: null }] },
  );
  const bad = harness(disputedBad);
  const badLogs = captureLogs();
  try {
    const plan = await bad.deps.planDisputeCancel({
      stripeEventId: EVENT,
      objectId: DISPUTE,
      stripeCustomerId: CUS,
      disputedSubscriptionId: SUB,
    });
    assert.equal(plan.disputed, "unresolved");
    assert.deepEqual(plan.subscriptionIds, []);
    assert.deepEqual(plan.eggheadSiblings, [SUB_2]);
  } finally {
    badLogs.restore();
  }
});

await test("2k. a list 404 (a deleted customer) still cancels the disputed subscription, with an alert", async () => {
  // The list yields a live sibling, then fails: the partial page is discarded.
  const fake = fakeStripe(
    { [SUB]: live(), [SUB_2]: live() },
    { listError: new FakeStripeError("resource_missing", 404) },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const result = await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.equal(result.status, "applied");
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB],
    );
    assert.equal(fake.state.get(SUB_2)?.status, "active");
    const alert = logs
      .all()
      .find((line) => line.includes("alert=dispute-cancel-siblings-unlisted"));
    assert.ok(alert?.includes(`"errorCode":"resource_missing"`), alert);
    // The reconcile still runs, on the now terminal disputed subscription.
    assert.deepEqual(h.reconciled, ["canceled"]);
  } finally {
    logs.restore();
  }
});

await test("2l. a list connection error retries the plan with nothing memoized", async () => {
  const fake = fakeStripe(
    { [SUB]: live(), [SUB_2]: live() },
    { listError: new FakeConnectionError() },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await assert.rejects(handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps), {
      message: DISPUTE_NOT_ENDED,
    });
    assert.deepEqual(fake.cancels, []);
    assert.equal(h.memo.has("plan dispute cancel"), false);
  } finally {
    logs.restore();
  }
});

await test("2m. a 403 on the disputed subscription's retrieve is unresolved and cancels nothing", async () => {
  const fake = fakeStripe(
    { [SUB]: live(), [SUB_2]: live() },
    { retrieveError: new FakeStripeError("forbidden", 403) },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const event = signalEvent("charge.dispute.funds_withdrawn");
    const result = await handleSubscriptionBillingEvent(
      { ...event, data: { ...event.data, routing: routed("cb", null) } },
      h.memoized,
      h.deps,
    );
    // Not cancelled: the signal takes its ordinary path for the subscription.
    assert.equal(result.status, "applied");
    assert.deepEqual(h.reconciled, ["active"]);
    assert.deepEqual(fake.cancels, []);
    assert.ok(logs.all().some((line) => line.includes("alert=dispute-cancel-disputed-unresolved")));
    // A transient retrieve error still retries.
    const transient = harness(
      fakeStripe({ [SUB]: live() }, { retrieveError: new FakeConnectionError() }),
    );
    await assert.rejects(
      handleSubscriptionBillingEvent(
        { ...event, data: { ...event.data, routing: routed("cb", null) } },
        transient.memoized,
        transient.deps,
      ),
      { message: DISPUTE_NOT_ENDED },
    );
    assert.equal(transient.memo.has("plan dispute cancel"), false);
  } finally {
    logs.restore();
  }
});

await test("2n. a malformed row excludes its id from the cancels, even beside a well-formed row", async () => {
  const fake = fakeStripe(
    { [SUB]: live(), [SUB_2]: live() },
    { extraListItems: [{ id: SUB_2, status: 7 }] },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(
      fake.cancels.map((cancel) => cancel.id),
      [SUB],
    );
    const alert = logs.all().find((line) => line.includes("alert=dispute-cancel-siblings-skipped"));
    assert.ok(alert?.includes(`"unresolved":"${SUB_2}"`), alert);
  } finally {
    logs.restore();
  }
});

await test("2o. the plan's retrieve is bound to the requested id: another id is unresolved", async () => {
  const fake = fakeStripe({ [SUB]: live() }, { retrieveAnswersAs: SUB_2 });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const event = signalEvent("charge.dispute.funds_withdrawn");
    const plan = await h.deps.planDisputeCancel({
      stripeEventId: EVENT,
      objectId: DISPUTE,
      stripeCustomerId: null,
      disputedSubscriptionId: SUB,
    });
    assert.equal(plan.disputed, "unresolved");
    assert.deepEqual(plan.subscriptionIds, []);
    const result = await handleSubscriptionBillingEvent(
      { ...event, data: { ...event.data, routing: routed("cb", null) } },
      h.memoized,
      h.deps,
    );
    // Not cancelled: the signal takes its ordinary path.
    assert.equal(result.status, "applied");
    assert.deepEqual(fake.cancels, []);
    assert.ok(logs.all().some((line) => line.includes("alert=dispute-cancel-disputed-unresolved")));
  } finally {
    logs.restore();
  }
});

await test("2p. the list omits the disputed row, then its retrieve answers 403: unresolved", async () => {
  // SUB is not on the customer's list, so the plan retrieves it directly.
  const fake = fakeStripe(
    { [SUB_2]: live() },
    { retrieveError: new FakeStripeError("forbidden", 403) },
  );
  const h = harness(fake);
  const plan = await h.deps.planDisputeCancel({
    stripeEventId: EVENT,
    objectId: DISPUTE,
    stripeCustomerId: CUS,
    disputedSubscriptionId: SUB,
  });
  assert.equal(plan.disputed, "unresolved");
  assert.deepEqual(plan.subscriptionIds, []);
  assert.deepEqual(plan.eggheadSiblings, [SUB_2]);
  assert.equal(plan.siblingsUnlisted, null);
});

await test("2q. the list fails deterministically, then the retrieve decides: missing or unresolved", async () => {
  const listGone = { listError: new FakeStripeError("resource_missing", 404) };
  const missing = harness(fakeStripe({ [SUB_2]: live() }, listGone));
  const logs = captureLogs();
  try {
    assert.deepEqual(
      await handleSubscriptionBillingEvent(withdrawn(), missing.memoized, missing.deps),
      { status: "skipped", reason: "dispute-subscription-missing" },
    );
    const forbidden = fakeStripe(
      { [SUB]: live(), [SUB_2]: live() },
      { ...listGone, retrieveError: new FakeStripeError("forbidden", 403) },
    );
    const plan = await harness(forbidden).deps.planDisputeCancel({
      stripeEventId: EVENT,
      objectId: DISPUTE,
      stripeCustomerId: CUS,
      disputedSubscriptionId: SUB,
    });
    assert.equal(plan.disputed, "unresolved");
    assert.deepEqual(plan.subscriptionIds, []);
    assert.equal(plan.siblingsUnlisted?.code, "resource_missing");
    assert.ok(
      logs
        .all()
        .some(
          (line) =>
            line.includes("alert=dispute-cancel-siblings-unlisted") &&
            line.includes(`"disputed":"missing"`),
        ),
    );
  } finally {
    logs.restore();
  }
});

await test("2r. siblings unlisted on a foreign dispute is a receipt, not an alert", async () => {
  const fake = fakeStripe(
    { [SUB]: live("foreign"), [SUB_2]: live() },
    { listError: new FakeStripeError("resource_missing", 404) },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.deepEqual(fake.cancels, []);
    const line = logs.all().find((entry) => entry.includes("dispute-cancel-siblings-unlisted"));
    assert.ok(line?.includes("receipt=dispute-cancel-siblings-unlisted"), line);
    assert.ok(line?.includes(`"disputed":"foreign"`), line);
  } finally {
    logs.restore();
  }
});

const endWith = (
  fake: Fake,
  request: Partial<Parameters<typeof cancelDisputedSubscription>[1]> = {},
) =>
  cancelDisputedSubscription(
    fake.stripe,
    { disputeId: DISPUTE, stripeCustomerId: CUS, stripeSubscriptionId: SUB, ...request },
    fake.askBuilder,
  );

await test("3. already canceled or missing: done without throwing, and the receipt says so", async () => {
  assert.deepEqual(
    await Promise.all(
      ["canceled", "incomplete_expired"].map((status) =>
        endWith(fakeStripe({ [SUB]: { status, tenant: "egghead" } })),
      ),
    ),
    ["already-canceled", "already-canceled"],
  );
  assert.equal(await endWith(fakeStripe({})), "missing");
  // Builder ended it, and its answer got lost: Stripe says it is canceled.
  const lost = fakeStripe(
    { [SUB]: live() },
    {
      builder: async ({ subscriptionId }) => {
        lost.state.set(subscriptionId, gone());
        throw new FixedMessageError("Membership payments are unavailable");
      },
    },
  );
  assert.equal(await endWith(lost), "already-canceled");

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

const oldPlanWithdrawn = () => signalEvent("charge.dispute.funds_withdrawn", "rails");
/** All five tries of the job, and what comes when they're used up: its one alarm. */
async function exhausted(
  event: ReturnType<typeof oldPlanWithdrawn>,
  h: ReturnType<typeof harness>,
  logs: ReturnType<typeof captureLogs>,
) {
  const [error] = await mapInOrder([1, 2, 3, 4, 5], () =>
    handleSubscriptionBillingEvent(event, h.memoized, h.deps).then(
      () => assert.fail("must throw for Inngest to retry"),
      (thrown: unknown) => thrown,
    ),
  );
  assert.deepEqual(
    logs.all().filter((line) => line.includes("alert=")),
    [],
    "no alarm while it still tries",
  );
  alarmFor(error, event);
  const alerts = logs.all().filter((line) => line.includes("alert="));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0] ?? "", /alert=retries-exhausted/);
  return alerts[0] ?? "";
}
await test("4. a customer Rails still bills: every live egghead plan ends, and no local row is touched", async () => {
  const fake = fakeStripe({ [SUB]: live(), [SUB_2]: live(), [SUB_OTHER_SITE]: live("foreign") });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const result = await handleSubscriptionBillingEvent(oldPlanWithdrawn(), h.memoized, h.deps);
    assert.deepEqual(result, { status: "old-plan-dispute", outcome: "cancelled" });
    assert.deepEqual(
      fake.cancels,
      [SUB, SUB_2].map((id) => ({ id, disputeId: DISPUTE, customerId: CUS })),
    );
    // Nothing loads or reconciles a local subscription: there is none.
    assert.deepEqual(h.steps, [
      "plan dispute cancel",
      `cancel disputed subscription ${SUB}`,
      `cancel disputed subscription ${SUB_2}`,
    ]);
    assert.deepEqual(h.reconciled, []);
    assert.deepEqual(
      logs.json().map((line) => [line["event"], line["stripe_subscription_id"], line["owner"]]),
      [
        ["subscription.dispute_cancelled", SUB, "rails"],
        ["subscription.dispute_cancelled", SUB_2, "rails"],
      ],
    );
    assert.deepEqual(
      logs.all().filter((line) => line.includes("alert=")),
      [],
    );
  } finally {
    logs.restore();
  }
});

await test("4a. Rails ended the plan first: it's over already, and nobody is alarmed", async () => {
  const logs = captureLogs();
  try {
    const before = harness(fakeStripe({ [SUB]: gone() }));
    assert.deepEqual(
      await handleSubscriptionBillingEvent(oldPlanWithdrawn(), before.memoized, before.deps),
      { status: "old-plan-dispute", outcome: "already-canceled" },
    );
    // Between our look and builder's cancel.
    const race = fakeStripe({ [SUB]: live() }, { builder: async () => "already-canceled" });
    const during = harness(race);
    assert.deepEqual(
      await handleSubscriptionBillingEvent(oldPlanWithdrawn(), during.memoized, during.deps),
      { status: "old-plan-dispute", outcome: "already-canceled" },
    );
    assert.deepEqual([...before.reconciled, ...during.reconciled], []);
    assert.deepEqual(
      logs.all().filter((line) => line.includes("alert=")),
      [],
    );
  } finally {
    logs.restore();
  }
});

await test("4b. a customer Rails still bills: money that came back and another site's plan end nothing", async () => {
  const logs = captureLogs();
  try {
    const won = harness(fakeStripe({ [SUB]: live() }, { builder: async () => "money-returned" }));
    assert.deepEqual(
      await handleSubscriptionBillingEvent(oldPlanWithdrawn(), won.memoized, won.deps),
      { status: "old-plan-dispute", outcome: "money-returned" },
    );
    const alerts = logs.all().filter((line) => line.includes("alert="));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0] ?? "", /alert=dispute-money-returned/);
    const fake = fakeStripe({ [SUB]: live("foreign"), [SUB_2]: live() });
    const foreign = harness(fake);
    assert.deepEqual(
      await handleSubscriptionBillingEvent(oldPlanWithdrawn(), foreign.memoized, foreign.deps),
      { status: "old-plan-dispute", outcome: "not-cancelled" },
    );
    assert.deepEqual(fake.cancels, []);
    const alone = harness(fakeStripe({ [SUB]: live("foreign") }));
    assert.deepEqual(
      await handleSubscriptionBillingEvent(oldPlanWithdrawn(), alone.memoized, alone.deps),
      { status: "old-plan-dispute", outcome: "not-cancelled" },
    );
    assert.deepEqual(
      logs.all().filter((line) => line.includes("alert=")),
      alerts,
      "another site's dispute is nobody's alarm",
    );
    assert.deepEqual([...won.reconciled, ...foreign.reconciled, ...alone.reconciled], []);
    assert.deepEqual(logs.json(), []);
  } finally {
    logs.restore();
  }
});

// Off from the start, before the plans are read, and before one is ended.
for (const [allowed, when] of ["at once", "before the look", "before the end"].entries()) {
  void test(`4c. a customer Rails still bills: changes are off ${when}, and the alert says whose it is`, async () => {
    const fake = fakeStripe({ [SUB]: live() });
    let asked = 0;
    const h = harness(fake, () => asked++ < allowed);
    const logs = captureLogs();
    try {
      assert.deepEqual(
        await handleSubscriptionBillingEvent(oldPlanWithdrawn(), h.memoized, h.deps),
        { status: "skipped", reason: "writes-blocked" },
      );
      assert.deepEqual(fake.cancels, []);
      const alerts = logs.all().filter((line) => line.includes("alert="));
      assert.equal(alerts.length, 1);
      assert.match(alerts[0] ?? "", /alert=dispute-cancel-writes-blocked .*"owner":"rails"/);
    } finally {
      logs.restore();
    }
  });
}

await test("4e. another site's plan that Stripe no longer has: the running egghead plan stays, and one alarm says what to check first", async () => {
  // Builder reads the disputed payment, finds another site's, and refuses.
  const fake = fakeStripe(
    { [SUB_2]: live() },
    {
      builder: async () => {
        throw new FixedMessageError("Membership payments are unavailable");
      },
    },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    const alert = await exhausted(oldPlanWithdrawn(), h, logs);
    assert.equal(fake.state.get(SUB_2)?.status, "active");
    assert.match(alert, /First check in Stripe that the disputed payment was for egghead/);
    // The disputed plan is gone, and that is all the log may say has ended.
    assert.deepEqual(
      logs.json().map((line) => [line["stripe_subscription_id"], line["outcome"]]),
      [[SUB, "missing"]],
    );
  } finally {
    logs.restore();
  }
});

await test("4f. a customer Rails still bills: out of tries, exactly one alarm and nothing else", async () => {
  const fake = fakeStripe(
    { [SUB]: live() },
    {
      builder: async () => {
        throw new FixedMessageError("Membership payments are unavailable");
      },
    },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await exhausted(oldPlanWithdrawn(), h, logs);
    assert.equal(fake.state.get(SUB)?.status, "active");
    assert.equal(fake.cancels.length, 5);
    assert.deepEqual([h.reconciled, logs.receipts(), logs.json()], [[], [], []]);
  } finally {
    logs.restore();
  }
});

for (const type of [
  "charge.dispute.created",
  "charge.dispute.closed",
  "charge.refunded",
  "invoice.payment_failed",
]) {
  void test(`4d. ${type} for a customer Rails still bills stays with Rails`, async () => {
    const fake = fakeStripe({ [SUB]: live() });
    const h = harness(fake);
    const logs = captureLogs();
    try {
      assert.deepEqual(
        await handleSubscriptionBillingEvent(signalEvent(type, "rails"), h.memoized, h.deps),
        { status: "not-owner", owner: "rails" },
      );
      assert.deepEqual([fake.cancels, h.steps], [[], []]);
    } finally {
      logs.restore();
    }
  });
}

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

/** What Inngest hands to `onFailure`: the last error, after its round trip. */
function alarmFor(error: unknown, event = withdrawn()) {
  alertOnRetriesExhausted({
    error: JSON.parse(
      JSON.stringify({
        name: Reflect.get(Object(error), "name"),
        message: Reflect.get(Object(error), "message"),
      }),
    ),
    event: { name: "inngest/function.failed", data: { event } },
  });
}
const refusal = (answer: () => Promise<never>) => ({ builder: answer });
for (const [where, options, message] of [
  [
    "a refusal or no answer from builder",
    refusal(async () => {
      throw new FixedMessageError("Membership payments are unavailable");
    }),
    DISPUTE_NOT_ENDED,
  ],
  [
    "a key that may not cancel",
    refusal(async () => {
      throw new FakeStripeError("more_permissions_required", 403);
    }),
    DISPUTE_NOT_ENDED,
  ],
  [
    "a failed status read",
    { retrieveError: new FakeStripeError("api_connection_error") },
    DISPUTE_NOT_ENDED,
  ],
] as const) {
  void test(`7. ${where} throws, so the step retries and then alerts, and never looks done`, async () => {
    const h = harness(fakeStripe({ [SUB]: live() }, options));
    const logs = captureLogs();
    try {
      const failed: unknown = await handleSubscriptionBillingEvent(
        withdrawn(),
        h.memoized,
        h.deps,
      ).then(
        () => assert.fail("must throw for Inngest to retry"),
        (error: unknown) => error,
      );
      alarmFor(failed);
      const alerts = logs.all().filter((line) => line.includes("alert="));
      assert.equal(alerts.length, 1);
      assert.match(alerts[0] ?? "", /alert=retries-exhausted/);
      const detail: unknown = JSON.parse((alerts[0] ?? "").replace(/^[^{]*/, ""));
      assert.equal(Reflect.get(Object(detail), "message"), message);
      assert.deepEqual(logs.receipts(), []);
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

await test("7a. why Stripe couldn't be read is in the log before the alert", async () => {
  const broken = new FakeStripeError("api_connection_error");
  const status = harness(fakeStripe({ [SUB]: live() }, { retrieveError: broken }));
  const plan = harness(fakeStripe({ [SUB]: live() }));
  plan.deps.planDisputeCancel = async () => Promise.reject(broken);
  const logs = captureLogs();
  try {
    await mapInOrder([status, plan], (h) =>
      assert.rejects(handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps), {
        message: DISPUTE_NOT_ENDED,
      }),
    );
    const cause = { name: broken.name, type: broken.type, code: broken.code };
    const warned = (code: string) => {
      const line = logs.all().find((entry) => entry.includes(`warning=${code} `)) ?? "";
      const detail: unknown = JSON.parse(line.replace(/^[^{]*/, "") || "{}");
      return detail;
    };
    assert.deepEqual(warned("dispute-status-unread"), {
      disputeId: DISPUTE,
      stripeSubscriptionId: SUB,
      ...cause,
    });
    assert.deepEqual(warned("dispute-plan-unread"), {
      stripeEventId: EVENT,
      stripeSubscriptionId: SUB,
      ...cause,
    });
  } finally {
    logs.restore();
  }
});

await test("7b. one plan that won't end doesn't hold up the others, and the log names it", async () => {
  // The first plan fails at once. The second one ends only later.
  const fake = fakeStripe(
    { [SUB]: live(), [SUB_2]: live() },
    {
      builder: async ({ subscriptionId }) => {
        if (subscriptionId === SUB) throw new Error("synthetic");
        await new Promise((resolve) => setTimeout(resolve, 20));
        fake.state.set(subscriptionId, gone());
        return "cancelled";
      },
    },
  );
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await assert.rejects(handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps), {
      message: DISPUTE_NOT_ENDED,
    });
    assert.equal(fake.state.get(SUB)?.status, "active");
    assert.equal(fake.state.get(SUB_2)?.status, "canceled");
    assert.equal(logs.receipts().length, 1);
    const warnings = logs.all().filter((line) => line.includes("warning=dispute-plan-not-ended"));
    assert.equal(warnings.length, 1);
    assert.ok(warnings.every((line) => line.includes(`"stripeSubscriptionId":"${SUB}"`)));
  } finally {
    logs.restore();
  }
});

await test("7c. the money came back: one alert of its own, no retry, and the plan runs on", async () => {
  const fake = fakeStripe({ [SUB]: live() }, { builder: async () => "money-returned" });
  const h = harness(fake);
  const logs = captureLogs();
  try {
    await handleSubscriptionBillingEvent(withdrawn(), h.memoized, h.deps);
    assert.equal(fake.cancels.length, 1);
    assert.deepEqual(h.reconciled, ["active"]);
    assert.deepEqual(
      logs.all().filter((line) => line.includes("alert=")),
      [
        `[egghead-subscriptions] alert=dispute-money-returned ${JSON.stringify({
          stripe_event_id: EVENT,
          dispute_id: DISPUTE,
          stripe_subscription_id: SUB,
          stripe_customer_id: CUS,
          owner: "cb",
          message: DISPUTE_MONEY_RETURNED,
        })}`,
      ],
    );
    // Nothing may say the plan ended.
    assert.deepEqual(logs.receipts(), []);
    assert.deepEqual(logs.json(), []);
  } finally {
    logs.restore();
  }
});

await test("7d. without a dispute or a customer to prove, builder isn't asked and a person looks", async () => {
  const fake = fakeStripe({ [SUB]: live() });
  await assert.rejects(endWith(fake, { disputeId: "unresolved" }), { message: DISPUTE_NOT_ENDED });
  await assert.rejects(endWith(fake, { stripeCustomerId: null }), { message: DISPUTE_NOT_ENDED });
  // The disputed plan is over or gone. The customer's other plans still count.
  await mapInOrder([fakeStripe({ [SUB]: gone() }), fakeStripe({})], (over) =>
    assert.rejects(endWith(over, { stripeCustomerId: null }), { message: DISPUTE_NOT_ENDED }),
  );
  assert.deepEqual(fake.cancels, []);
});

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
    // Each blocked cancel step logs its own skip, naming its subscription.
    const stepSkips = logs
      .all()
      .filter(
        (line) => line.includes("skipped reason=writes-blocked") && line.includes("disputeId"),
      )
      .map((line): unknown => JSON.parse(line.slice(line.indexOf("{"))))
      .map((detail) => Reflect.get(Object(detail), "stripeSubscriptionId"));
    assert.equal(stepSkips.length, 2);
    assert.deepEqual(new Set(stepSkips), new Set([SUB, SUB_2]));
    // One alert each: at the start, at the plan, and at each of the two cancels.
    const alerts = logs.all().filter((line) => line.includes("alert="));
    assert.equal(alerts.length, 4);
    for (const line of alerts) {
      assert.match(line, /alert=dispute-cancel-writes-blocked /);
      assert.ok(line.includes(JSON.stringify(DISPUTE_WRITES_BLOCKED)), line);
      assert.ok(line.includes(EVENT), line);
    }
    // Another signal that meets the same block stays quiet.
    const quiet = harness(fake, () => false);
    await handleSubscriptionBillingEvent(
      signalEvent("invoice.payment_failed"),
      quiet.memoized,
      quiet.deps,
    );
    assert.equal(logs.all().filter((line) => line.includes("alert=")).length, 4);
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
