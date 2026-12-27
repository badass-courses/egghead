// A payment from before the deletion no longer holds somebody, if every
// condition is shown. No database and no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { publicReceipt, type RailsFacts, type Row, type StripeEvidence } from "./erasure-cb-model";
import { fixture, planFixture } from "./erasure-cb-preaxiom.fixtures";
import { sequence } from "./erasure-cb-sequence";
import { readStripe, type BillingIdentity } from "./erasure-cb-stripe";

const key = "synthetic-pre-axiom-key";
const ERASED = "2026-06-01T00:00:00.000Z";
const AS_OF = Date.parse("2026-12-10T18:00:00Z");
type State = NonNullable<ReturnType<StripeEvidence["get"]>>;
/** Undefined on purpose stands for something nobody read. */
type Unread<T> = { [K in keyof T]?: T[K] | undefined };
type Case = {
  facts?: Unread<RailsFacts>;
  stripe?: Unread<State>;
  purchase?: Row;
  charge?: Row;
  subscription?: Row;
};

/** A plan that ended and one purchase, both paid before the deletion. */
async function person({ facts, stripe, purchase, charge, subscription }: Case = {}) {
  const input = await fixture();
  Object.assign(input.facts, {
    erasureAt: ERASED,
    authoritySource: "axiom-completed-deletion-start",
    activityAfterDeletion: 0,
    ...facts,
  });
  const state: State = {
    live: 0,
    latest: Date.parse("2024-01-01T00:00:00Z"),
    recentPaid: true,
    complete: true,
    openDisputes: 0,
    paidSinceErasure: false,
    earlierCharges: [{ id: "ch_plan", at: Date.parse("2026-02-01T09:30:00Z"), kind: "plan" }],
    coverageGaps: [],
  };
  input.stripe.set("synthetic", Object.assign(state, stripe));
  Object.assign(input.snapshot, {
    egghead_MerchantCustomer: [
      {
        id: "customer",
        userId: "synthetic",
        identifier: "cus_x",
        createdAt: "2024-01-01 00:00:00.000",
      },
    ],
    egghead_MerchantSubscription: [
      {
        id: "plan",
        merchantCustomerId: "customer",
        identifier: "sub_x",
        createdAt: "2024-01-01 00:00:00.000",
      },
    ],
    egghead_Subscription: [
      {
        id: "subscription",
        merchantSubscriptionId: "plan",
        status: "canceled",
        fields: null,
        createdAt: "2024-01-01 00:00:00.000",
        ...subscription,
      },
    ],
    egghead_MerchantCharge: [
      {
        id: "charge",
        userId: "synthetic",
        merchantCustomerId: "customer",
        merchantSubscriptionId: null,
        identifier: "ch_course",
        createdAt: "2026-03-14 15:09:26.535",
        ...charge,
      },
    ],
    egghead_Purchase: [
      {
        id: "purchase",
        userId: "synthetic",
        merchantChargeId: "charge",
        merchantSessionId: null,
        totalAmount: "42.00",
        status: "Valid",
        createdAt: "2026-03-14 15:09:26.535",
        ...purchase,
      },
    ],
  });
  return input;
}
async function planned(input: Case) {
  const plan = await planFixture(await person(input));
  const candidate = plan.candidates[0];
  assert.ok(candidate);
  const target = publicReceipt({ plan, key, source: "fixture", schema: "fixture", asOf: AS_OF })
    .targets[0];
  assert.ok(target);
  return { candidate, target };
}

void test("all five shown: the person is cleared, and the receipt says what they paid for and when", async () => {
  const { candidate, target } = await planned({});
  assert.equal(candidate.group, "delete");
  assert.deepEqual(candidate.blockers, []);
  assert.deepEqual(candidate.clearedDespiteEarlierPayment, {
    lastPaymentAt: "2026-03-14T15:09:26.535Z",
    kinds: ["bought", "plan"],
  });
  // The receipt has the day only.
  assert.deepEqual(target.clearedDespiteEarlierPayment, {
    lastPaymentOn: "2026-03-14",
    kinds: ["bought", "plan"],
  });
});

void test("each way of paying gets its kind", async () => {
  const refunded = { purchase: { status: "Refunded" } };
  const noCharge = { recentPaid: false, earlierCharges: [] };
  const inRails = (selfInitiated?: boolean): Case => ({
    ...refunded,
    stripe: noCharge,
    facts: {
      purchases: [
        {
          createdAt: "2026-05-31T23:59:59.999Z",
          unrefunded: true,
          ...(selfInitiated === undefined ? {} : { selfInitiated }),
        },
      ],
    },
  });
  const cases: [string, Case, string[]][] = [
    ["a plan that ended", refunded, ["plan"]],
    ["something bought for good", { stripe: noCharge }, ["bought"]],
    [
      "a plan's own purchase row",
      { stripe: noCharge, charge: { merchantSubscriptionId: "plan" } },
      ["plan"],
    ],
    [
      "a purchase without its charge",
      { stripe: noCharge, purchase: { merchantChargeId: null } },
      ["unknown"],
    ],
    ["bought in Rails", inRails(true), ["bought"]],
    ["a gift in Rails", inRails(false), ["gift"]],
    ["Rails doesn't say", inRails(), ["unknown"]],
    [
      "one payment, both here and at Stripe",
      {
        stripe: {
          earlierCharges: [
            { id: "ch_course", at: Date.parse("2026-03-14T15:09:26Z"), kind: "plan" },
          ],
        },
      },
      ["plan"],
    ],
  ];
  await sequence(cases, async ([name, input, kinds]) => {
    const { candidate } = await planned(input);
    assert.equal(candidate.group, "delete", name);
    assert.deepEqual(candidate.clearedDespiteEarlierPayment?.kinds, kinds, name);
  });
});

void test("any one condition not shown keeps the person in paid, without a mark", async () => {
  const cases: [string, Case][] = [
    ["a live plan at Stripe", { stripe: { live: 1 } }],
    [
      "a live plan in Rails",
      { facts: { subscriptions: [{ createdAt: "2024-01-01T00:00:00.000Z", live: true }] } },
    ],
    ...["active", "trialing", "past_due", "unpaid", "incomplete", "paused", "Canceled", ""].map(
      (status): [string, Case] => [`a plan here that is "${status}"`, { subscription: { status } }],
    ),
    ["a plan here whose JSON says live", { subscription: { fields: '{"status":"active"}' } }],
    ["a plan here whose JSON can't be read", { subscription: { fields: "{" } }],
    ["an open dispute", { stripe: { openDisputes: 1 } }],
    ["disputes nobody read", { stripe: { openDisputes: undefined } }],
    ["a payment at Stripe since the deletion", { stripe: { paidSinceErasure: true } }],
    ["nobody looked for one", { stripe: { paidSinceErasure: undefined } }],
    ["a purchase here since then", { purchase: { createdAt: "2026-06-01 00:00:00.001" } }],
    ["one at the very moment", { purchase: { createdAt: "2026-06-01 00:00:00.000" } }],
    [
      "a refunded one since then",
      { purchase: { createdAt: "2026-07-01 00:00:00.000", status: "Refunded" } },
    ],
    ["a purchase here without a date", { purchase: { createdAt: null } }],
    ["a charge here since then", { charge: { createdAt: "2026-06-01 00:00:00.001" } }],
    ["a charge here without a date", { charge: { createdAt: null } }],
    [
      "a purchase in Rails since then",
      {
        facts: {
          purchases: [
            { createdAt: "2026-07-01T00:00:00.000Z", unrefunded: false, selfInitiated: true },
          ],
        },
      },
    ],
    ["Stripe's answer is incomplete", { stripe: { complete: false } }],
    ["Stripe's answer doesn't say", { stripe: { complete: undefined } }],
    [
      "a payment at Stripe nobody can date",
      { purchase: { status: "Refunded" }, stripe: { earlierCharges: undefined } },
    ],
    ["a gap in it", { stripe: { coverageGaps: ["GUEST_CHARGES_UNCHECKED"] } }],
    [
      "a newer Rails account on the address",
      {
        facts: {
          ownRailsUserId: "17",
          newerRailsAccounts: [{ railsUserId: "18", createdAt: "2026-07-01T00:00:00.000Z" }],
        },
      },
    ],
  ];
  await sequence(cases, async ([name, input]) => {
    const { candidate, target } = await planned(input);
    assert.equal(candidate.group, "paid", name);
    assert.equal(candidate.clearedDespiteEarlierPayment, undefined, name);
    assert.equal(Object.hasOwn(target, "clearedDespiteEarlierPayment"), false, name);
  });
  const undated = await planned({ facts: { erasureAt: null, authoritySource: undefined } });
  assert.equal(undated.candidate.group, "erasure-time-unknown");
  assert.equal(undated.candidate.clearedDespiteEarlierPayment, undefined);
});

void test("the rule takes away only the payment: a return or a renewal afterwards still holds", async () => {
  const returned = await planned({ facts: { activityAfterDeletion: 1 } });
  assert.equal(returned.candidate.group, "returned");
  assert.equal(returned.candidate.clearedDespiteEarlierPayment, undefined);
  const charged = await planned({
    stripe: { paidChargesAfterErasure: 1, paidChargeIdsAfterErasure: ["ch_new"] },
  });
  assert.equal(charged.candidate.group, "charged after erasure");
  assert.equal(charged.candidate.clearedDespiteEarlierPayment, undefined);
});

void test("a payment that never held anybody leaves no mark, and older purchases are only shown", async () => {
  const stripe = { recentPaid: false, earlierCharges: [], openDisputes: undefined };
  const older = { createdAt: "2019-05-04 10:00:00.000" };
  const without = await planned({
    stripe,
    purchase: { ...older, status: "Refunded" },
    charge: older,
  });
  assert.equal(without.candidate.group, "delete");
  assert.equal(without.candidate.olderPurchases, undefined);
  const input: Case = {
    stripe,
    purchase: older,
    charge: older,
    facts: {
      purchases: [
        { createdAt: "2018-01-02T03:04:05.000Z", unrefunded: true, selfInitiated: true },
        { createdAt: "2017-01-02T03:04:05.000Z", unrefunded: false, selfInitiated: true },
      ],
    },
  };
  const { candidate, target } = await planned(input);
  assert.equal(candidate.group, "delete");
  assert.equal(candidate.clearedDespiteEarlierPayment, undefined);
  assert.deepEqual(target.olderPurchases, [
    { on: "2018-01-02", kind: "bought", from: "rails" },
    { on: "2019-05-04", kind: "bought", from: "new-site" },
  ]);
  // Shown to the reader, but no part of what apply compares.
  const refundedSince = await planned({ ...input, facts: { purchases: [] } });
  assert.equal(refundedSince.target.olderPurchases?.length, 1);
  assert.equal(refundedSince.target.commitment, target.commitment);
});

/** One plan payment at this time. */
const planPaidAt = (iso: string): Case => ({
  stripe: { earlierCharges: [{ id: "ch_plan", at: Date.parse(iso), kind: "plan" }] },
});

void test("the commitment covers the mark to the millisecond, so a changed one can't be applied", async () => {
  const commitment = async (input: Case) => (await planned(input)).target.commitment;
  const last = await commitment(planPaidAt("2026-04-01T00:00:00.000Z"));
  assert.equal(await commitment(planPaidAt("2026-04-01T00:00:00.000Z")), last);
  assert.notEqual(await commitment(planPaidAt("2026-04-01T00:00:00.001Z")), last);
  assert.notEqual(
    await commitment({
      stripe: {
        earlierCharges: [
          { id: "ch_plan", at: Date.parse("2026-04-01T00:00:00Z"), kind: "unknown" },
        ],
      },
    }),
    last,
  );
});

const page = (data: unknown[], has_more = false) => Response.json({ data, has_more });
type Dispute = { status: string; customer?: string | null };
/** What the pass asks Stripe for one person, with these charges and disputes. */
async function askStripe(
  input: {
    charges?: Record<string, unknown>[];
    disputes?: Dispute[] | "fails" | "never ends";
    subscription?: string;
    identity?: Partial<BillingIdentity>;
    facts?: Partial<RailsFacts>;
  } = {},
) {
  const { facts } = await person(input.facts ? { facts: input.facts } : {});
  const email = "preaxiom@example.invalid";
  let disputeReads = 0;
  const evidence = await readStripe({
    key: "synthetic",
    hmacKey: key,
    asOf: AS_OF,
    onFault: () => {},
    wait: async () => {},
    identities: [
      {
        id: "synthetic",
        hmac: await suppressionHmac(email, key),
        emails: [email],
        customerIds: ["cus_x"],
        rails: facts,
        ...input.identity,
      },
    ],
    http: async (raw, init) => {
      assert.equal(init?.method, "GET");
      const url = new URL(raw instanceof Request ? raw.url : raw);
      if (url.pathname === "/v1/disputes") {
        disputeReads++;
        assert.equal(url.searchParams.get("limit"), "100");
        if (input.disputes === "fails") return new Response("", { status: 403 });
        if (input.disputes === "never ends")
          return page([{ id: `dp_${disputeReads}`, status: "won", charge: "ch_old" }], true);
        return page(
          (input.disputes ?? []).map((dispute, index) => ({
            id: `dp_${index}`,
            status: dispute.status,
            charge: {
              id: "ch_d",
              created: 1,
              paid: true,
              refunded: false,
              customer: dispute.customer,
            },
          })),
        );
      }
      if (url.pathname === "/v1/subscriptions")
        return page([
          { id: "sub_x", created: 1_700_000_000, status: input.subscription ?? "canceled" },
        ]);
      if (url.pathname === "/v1/charges" && url.searchParams.has("customer"))
        return page(input.charges ?? [charge("2026-02-01T09:30:00Z", { subscription: "sub_x" })]);
      return page([]);
    },
  });
  const state = evidence.get("synthetic");
  assert.ok(state);
  return { state, disputeReads };
}
let charges = 0;
const charge = (
  at: string,
  invoice?: { subscription: string | null } | string | null,
  more: Record<string, unknown> = {},
) => ({
  id: `ch_${++charges}`,
  created: Date.parse(at) / 1000,
  paid: true,
  refunded: false,
  customer: "cus_x",
  ...(invoice === undefined
    ? {}
    : {
        invoice:
          invoice && typeof invoice === "object" ? { billing_reason: null, ...invoice } : invoice,
      }),
  ...more,
});

void test("Stripe's charges: earlier ones with their kind, and anything since the deletion", async () => {
  const { state } = await askStripe({
    charges: [
      charge("2026-02-01T00:00:00Z", { subscription: "sub_x" }),
      charge("2026-02-02T00:00:00Z", { subscription: null }),
      charge("2026-02-03T00:00:00Z", null),
      charge("2026-02-04T00:00:00Z", "in_unread"),
      charge("2026-02-05T00:00:00Z"),
      charge("2026-02-06T00:00:00Z", null, { refunded: true }),
      charge("2026-02-07T00:00:00Z", null, { paid: false }),
      charge("2026-05-31T23:59:59Z", null),
    ],
  });
  assert.deepEqual(
    state.earlierCharges?.map(({ at, kind }) => [new Date(at).toISOString().slice(5, 10), kind]),
    [
      ["02-01", "plan"],
      ["02-02", "bought"],
      ["02-03", "bought"],
      ["02-04", "unknown"],
      ["02-05", "unknown"],
      ["05-31", "bought"],
    ],
  );
  assert.equal(state.paidSinceErasure, false);
  // Stripe counts whole seconds, so one in the deletion's own second counts as after it.
  const since = async (
    at: string,
    more: Record<string, unknown> = {},
    facts?: Partial<RailsFacts>,
  ) =>
    (await askStripe({ charges: [charge(at, null, more)], ...(facts ? { facts } : {}) })).state
      .paidSinceErasure;
  assert.equal(await since("2026-06-01T00:00:00Z"), true);
  assert.equal(
    await since("2026-05-31T23:59:59Z", {}, { erasureAt: "2026-05-31T23:59:59.999Z" }),
    true,
  );
  assert.equal(await since("2026-07-01T00:00:00Z", { refunded: true }), true);
  assert.equal(await since("2026-07-01T00:00:00Z", { paid: false }), false);
});

void test("open disputes are read once an earlier payment would hold the person, and only then", async () => {
  assert.deepEqual(
    [(await askStripe()).state.openDisputes, (await askStripe()).disputeReads],
    [0, 1],
  );
  const none = { charges: [] };
  assert.equal(
    (await askStripe({ ...none, identity: { hasRecentPurchase: true } })).disputeReads,
    1,
  );
  const unread: [string, Parameters<typeof askStripe>[0]][] = [
    ["no payment", none],
    [
      "only a refunded one",
      { charges: [charge("2026-02-01T00:00:00Z", null, { refunded: true })] },
    ],
    ["a live plan", { subscription: "past_due" }],
    ["a payment since the deletion", { charges: [charge("2026-07-01T00:00:00Z", null)] }],
    ["a CourseBuilder-native request", { facts: { authoritySource: "cb-native-request" } }],
    [
      "no deletion date",
      {
        charges: [],
        identity: { hasRecentPurchase: true },
        facts: { erasureAt: null, preAxiomBindings: undefined },
      },
    ],
  ];
  await sequence(unread, async ([name, input]) => {
    const { state, disputeReads } = await askStripe(input);
    assert.equal(disputeReads, 0, name);
    assert.equal(state.openDisputes, undefined, name);
  });
});

void test("every dispute that isn't over counts as open, also a state this code doesn't know", async () => {
  const open = async (status: string, customer: string | null = "cus_x") =>
    (await askStripe({ disputes: [{ status, customer }] })).state.openDisputes;
  await sequence(
    [
      "needs_response",
      "under_review",
      "warning_needs_response",
      "warning_under_review",
      "brand_new",
    ],
    async (status) => assert.equal(await open(status), 1, status),
  );
  await sequence(["won", "lost", "warning_closed"], async (status) =>
    assert.equal(await open(status), 0, status),
  );
  assert.equal(await open("under_review", "cus_other"), 0, "somebody else's");
});

void test("a dispute list that fails, stops early or hides an owner counts as unread, and nothing else changes", async () => {
  const lists: [string, Parameters<typeof askStripe>[0], number][] = [
    ["refused", { disputes: "fails" }, 1],
    ["longer than the limit", { disputes: "never ends" }, 100],
    ["an open one without an owner", { disputes: [{ status: "under_review", customer: null }] }, 1],
  ];
  await sequence(lists, async ([name, input, reads]) => {
    const { state, disputeReads } = await askStripe(input);
    assert.equal(disputeReads, reads, name);
    assert.equal(state.openDisputes, undefined, name);
    // So it can't take anybody else out of the group they have today.
    assert.equal(state.complete, true, name);
    assert.deepEqual(state.coverageGaps, [], name);
    const { candidate } = await planned({ stripe: { ...state, openDisputes: state.openDisputes } });
    assert.equal(candidate.group, "paid", name);
  });
});
