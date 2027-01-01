// A payment from before the deletion no longer holds somebody, if every
// condition is shown. No database and no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { earlierPaymentOnly } from "./erasure-cb-earlier-payment";
import { publicReceipt, type RailsFacts, type Row, type StripeEvidence } from "./erasure-cb-model";
import { fixture, planFixture } from "./erasure-cb-preaxiom.fixtures";
import { sequence } from "./erasure-cb-sequence";
import {
  createGuestLedger,
  guestLedgerDiagnostics,
  readStripe,
  type BillingIdentity,
} from "./erasure-cb-stripe";

const key = "synthetic-pre-axiom-key";
const ERASED = "2026-06-01T00:00:00.000Z";
const AS_OF = Date.parse("2026-12-10T18:00:00Z");
type State = NonNullable<ReturnType<StripeEvidence["get"]>>;
const time = (iso: string) => Date.parse(iso);
const PLAN = {
  id: "ch_plan",
  at: time("2026-02-01T09:30:00Z"),
  kind: "plan" as const,
  amountRefunded: 0,
};
const COURSE = {
  id: "ch_course",
  at: time("2026-03-14T15:09:26Z"),
  kind: "bought" as const,
  amountRefunded: 0,
};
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
    moneyInFlight: false,
    earlierCharges: [PLAN, COURSE],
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
    deletedAt: ERASED,
    deletionSource: "axiom-completed-deletion-start",
    lastPaymentAt: "2026-03-14T15:09:26.000Z",
    kinds: ["bought", "plan"],
    charges: [
      { id: "ch_course", amountRefunded: 0 },
      { id: "ch_plan", amountRefunded: 0 },
    ],
  });
  // The receipt has days only, and no charge ids.
  assert.deepEqual(target.clearedDespiteEarlierPayment, {
    deletedOn: "2026-06-01",
    deletionSource: "axiom-completed-deletion-start",
    lastPaymentOn: "2026-03-14",
    kinds: ["bought", "plan"],
  });
  const custody = await planned({ facts: { authoritySource: "custody-erase-receipt" } });
  assert.equal(
    custody.target.clearedDespiteEarlierPayment?.deletionSource,
    "custody-erase-receipt",
  );
});

const inRails = (purchase: Partial<RailsFacts["purchases"][number]>): Case => ({
  purchase: { status: "Refunded" },
  facts: {
    purchases: [
      {
        createdAt: "2026-03-14T15:09:27.000Z",
        unrefunded: true,
        selfInitiated: true,
        ...purchase,
      },
    ],
  },
});
void test("a purchase clears only if Stripe showed its charge", async () => {
  const kinds = async (input: Case) => {
    const { candidate } = await planned(input);
    assert.equal(
      candidate.group === "delete",
      candidate.clearedDespiteEarlierPayment !== undefined,
    );
    return candidate.clearedDespiteEarlierPayment?.kinds ?? candidate.group;
  };
  assert.deepEqual(await kinds({ stripe: { earlierCharges: [COURSE] } }), ["bought"]);
  assert.deepEqual(await kinds(inRails({ chargeId: "ch_course" })), ["bought", "plan"]);
  const held: [string, Case][] = [
    ["not among the charges", { stripe: { earlierCharges: [PLAN] } }],
    ["without its charge", { purchase: { merchantChargeId: null } }],
    ["whose charge row is gone", { purchase: { merchantChargeId: "gone" } }],
    ["in Rails, not among the charges", inRails({ chargeId: "ch_elsewhere" })],
    ["in Rails without a charge", inRails({ chargeId: null })],
    ["in Rails, from evidence that doesn't say", inRails({})],
    ["a gift", inRails({ selfInitiated: false })],
  ];
  await sequence(held, async ([name, input]) => assert.equal(await kinds(input), "paid", name));
  // One that didn't hold anybody before needs no charge: refunded, or over a year old.
  const cleared: [string, Case][] = [
    ["refunded here", { purchase: { status: "Refunded", merchantChargeId: null } }],
    ["refunded in Rails", inRails({ unrefunded: false, chargeId: null })],
    ["old, here", { purchase: { createdAt: "2019-05-04 10:00:00.000", merchantChargeId: null } }],
    ["old, in Rails", inRails({ createdAt: "2019-05-04T10:00:00.000Z", chargeId: null })],
    ["an old gift", inRails({ createdAt: "2017-12-20T10:00:00.000Z", selfInitiated: false })],
  ];
  await sequence(cleared, async ([name, input]) =>
    assert.deepEqual(await kinds(input), ["bought", "plan"], name),
  );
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
    ["money on its way", { stripe: { moneyInFlight: true } }],
    ["nobody looked for that", { stripe: { moneyInFlight: undefined } }],
    [
      "a charge from the deletion's own second",
      { stripe: { earlierCharges: [COURSE, { ...PLAN, at: time(ERASED) - 999 }] } },
    ],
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

void test("the rule itself has no answer for somebody with a live plan", async () => {
  const answer = async (input: Case) => {
    const { facts, stripe } = await person(input);
    return earlierPaymentOnly({
      erasedAt: time(ERASED),
      asOf: AS_OF,
      rails: facts,
      stripe: stripe.get("synthetic"),
      purchases: [],
      charges: [],
      subscriptions: [],
    });
  };
  assert.notEqual(await answer({}), null);
  assert.equal(await answer({ stripe: { live: 1 } }), null);
  const live = { createdAt: "2024-01-01T00:00:00.000Z", live: true };
  assert.equal(await answer({ facts: { subscriptions: [live] } }), null);
});

void test("the rule takes away only the payment: a return or a renewal afterwards still holds", async () => {
  // A plan started and ended after the deletion, without a payment.
  const trial = await planned({ stripe: { latest: time("2026-07-01T00:00:00Z") } });
  assert.equal(trial.candidate.group, "returned");
  const trialHere = await planned({ subscription: { createdAt: "2026-07-01 00:00:00.000" } });
  assert.equal(trialHere.candidate.group, "returned");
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

/** Rails 17 was deleted, and has paid only by the old site. Others have the address since. */
const besideNewer = async (
  accounts: NonNullable<RailsFacts["newerRailsAccounts"]>,
  { facts, stripe }: Pick<Case, "facts" | "stripe"> = {},
  change?: (input: Awaited<ReturnType<typeof person>>) => void,
) => {
  const input = await person({
    facts: {
      firstDeletionStartedAt: ERASED,
      lastDeletionCompletedAt: ERASED,
      resolvedRailsUserId: null,
      railsUserCount: 1 + accounts.length,
      ownRailsUserId: "17",
      newerRailsAccounts: accounts,
      preAxiomBindings: [
        {
          railsUserId: "17",
          optOutSource: "login",
          scrambled: true,
          namesClear: true,
          canContact: false,
          otherLiveUsers: accounts.length,
        },
      ],
      ...facts,
    },
    ...(stripe ? { stripe } : {}),
  });
  for (const table of [
    "MerchantCustomer",
    "MerchantSubscription",
    "Subscription",
    "MerchantCharge",
    "Purchase",
  ])
    input.snapshot[`egghead_${table}`] = [];
  change?.(input);
  const [candidate] = (await planFixture(input)).candidates;
  assert.ok(candidate);
  return candidate;
};
const unused = { railsUserId: "18", createdAt: "2026-06-01T00:00:42.000Z", neverUsed: true };

void test("a newer account nobody ever used doesn't bring an earlier payment back", async () => {
  const cleared = await besideNewer([unused]);
  assert.equal(cleared.group, "delete");
  assert.deepEqual(cleared.blockers, []);
  assert.deepEqual(cleared.clearedDespiteEarlierPayment?.kinds, ["bought", "plan"]);
  assert.deepEqual(cleared.newerRailsUserIds, ["18"], "still named");
  const second = { ...unused, railsUserId: "19" };
  assert.equal((await besideNewer([unused, second])).group, "delete", "two of them");

  // The payment holds again as soon as one of them was used, or nobody knows.
  const { neverUsed: _, ...unknown } = unused;
  await sequence(
    [[{ ...unused, neverUsed: false }], [unknown], [unused, { ...second, neverUsed: false }]],
    async (accounts) => {
      const held = await besideNewer(accounts);
      assert.equal(held.group, "paid");
      assert.deepEqual(held.blockers, ["paid"]);
      assert.equal(held.clearedDespiteEarlierPayment, undefined);
    },
  );

  // It answers for the payment alone.
  const live = { createdAt: "2024-01-01T00:00:00.000Z", live: true };
  const paid: [string, Pick<Case, "facts" | "stripe">][] = [
    ["a plan that runs at Stripe", { stripe: { live: 1 } }],
    ["a plan that runs in Rails", { facts: { subscriptions: [live] } }],
    ["a running plan Rails only counted", { facts: { preAxiomLiveSubscriptions: 1 } }],
    ["an open dispute", { stripe: { openDisputes: 1 } }],
    ["a payment since the deletion", { stripe: { paidSinceErasure: true } }],
    ["an open invoice", { stripe: { moneyInFlight: true } }],
  ];
  await sequence(paid, async ([name, more]) => {
    const held = await besideNewer([unused], more);
    assert.notEqual(held.group, "delete", name);
    assert.deepEqual(held.blockers, ["paid"], name);
  });
  const others: [string, Pick<Case, "facts" | "stripe">, string][] = [
    [
      "an account from before the deletion",
      { facts: { newerRailsAccounts: [{ ...unused, createdAt: "2026-05-31T23:59:59.000Z" }] } },
      "newer_account_unclear",
    ],
    [
      "a live account nobody named",
      { facts: { newerRailsAccounts: [unused], preAxiomBindings: undefined } },
      "newer_account_unclear",
    ],
    ["the facts are another account's", { facts: { ownRailsUserId: "20" } }, "binding_unclear"],
  ];
  await sequence(others, async ([name, more, reason]) => {
    const held = await besideNewer([unused], more);
    assert.equal(held.group, "held: unresolved coverage", name);
    assert.deepEqual(held.blockers, [reason], name);
  });
  const usedHere = await besideNewer([unused], {}, (input) => {
    input.snapshot["egghead_Session"] = [
      { id: "s", userId: "synthetic", createdAt: "2026-01-01 00:00:00.000" },
    ];
  });
  assert.notEqual(usedHere.group, "delete");
});

/** One plan payment at this time. */
const planPaidAt = (iso: string): Case => ({
  stripe: { earlierCharges: [COURSE, { ...PLAN, at: time(iso) }] },
});

void test("the commitment covers the mark to the millisecond, so a changed one can't be applied", async () => {
  const commitment = async (input: Case) => (await planned(input)).target.commitment;
  const last = await commitment(planPaidAt("2026-04-01T00:00:00.000Z"));
  assert.equal(await commitment(planPaidAt("2026-04-01T00:00:00.000Z")), last);
  assert.notEqual(await commitment(planPaidAt("2026-04-01T00:00:00.001Z")), last);
  const other = async (charges: State["earlierCharges"]) =>
    commitment({ stripe: { earlierCharges: charges } });
  const base = await other([PLAN, COURSE]);
  assert.equal(await other([COURSE, PLAN]), base, "in any order");
  assert.notEqual(await other([{ ...PLAN, kind: "unknown" }, COURSE]), base);
  // Neither of these changes the day or the kinds in the receipt.
  assert.notEqual(await other([{ ...PLAN, amountRefunded: 100 }, COURSE]), base, "a part refunded");
  assert.notEqual(await other([PLAN, { ...PLAN, id: "ch_second" }, COURSE]), base, "one more");
});

const page = (data: unknown[], has_more = false) => Response.json({ data, has_more });
type Dispute = { status: string; customer?: string | null };
/** What the pass asks Stripe for one person, with these charges and disputes. */
async function askStripe(
  input: {
    charges?: Record<string, unknown>[];
    disputes?: Dispute[] | "fails" | "never ends";
    /** Rows by path and status filter: "invoices open", "invoices draft", "payment_intents".
     * "charges" is the second read of them. */
    unfinished?: Record<string, Record<string, unknown>[] | "fails">;
    guests?: Record<string, unknown>[];
    /** Charges that are there only when the charges are read again. */
    lateCharges?: Record<string, unknown>[];
    subscription?: string;
    subscribedAt?: string;
    identity?: Partial<BillingIdentity>;
    facts?: Partial<RailsFacts>;
  } = {},
) {
  const { facts } = await person(input.facts ? { facts: input.facts } : {});
  const email = "preaxiom@example.invalid";
  const theirs = input.charges ?? [charge("2026-02-01T09:30:00Z", { subscription: "sub_x" })];
  const started = Math.ceil(Date.now() / 1000);
  let disputeReads = 0;
  let chargeReads = 0;
  const lateReads: string[] = [];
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
      if (url.pathname === "/v1/invoices" || url.pathname === "/v1/payment_intents") {
        assert.equal(url.searchParams.get("customer"), "cus_x");
        const name = [url.pathname.slice(4), url.searchParams.get("status")]
          .filter((part) => part !== null)
          .join(" ");
        lateReads.push(name);
        const rows = input.unfinished?.[name] ?? [];
        return rows === "fails" ? new Response("", { status: 403 }) : page(rows);
      }
      if (url.pathname === "/v1/subscriptions")
        return page([
          {
            id: "sub_x",
            created: time(input.subscribedAt ?? "2023-11-14T22:13:20Z") / 1000,
            status: input.subscription ?? "canceled",
          },
        ]);
      if (url.pathname === "/v1/charges" && url.searchParams.has("customer")) {
        if (++chargeReads === 1) return page(theirs);
        assert.equal(url.searchParams.get("customer"), "cus_x");
        const since = Number(url.searchParams.get("created[gte]"));
        assert.ok(
          since <= started - 3600 && since > started - 3660,
          "from an hour before the first read",
        );
        lateReads.push("charges");
        const rows = input.unfinished?.["charges"] ?? [...theirs, ...(input.lateCharges ?? [])];
        return rows === "fails" ? new Response("", { status: 403 }) : page(rows);
      }
      if (url.pathname === "/v1/charges") return page(input.guests ?? []);
      return page([]);
    },
  });
  const state = evidence.get("synthetic");
  assert.ok(state);
  return { state, disputeReads, lateReads };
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
  status: "succeeded",
  captured: true,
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
      charge("2026-02-07T00:00:00Z", null, { paid: false, status: "failed" }),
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
  assert.equal(await since("2026-07-01T00:00:00Z", { paid: false, status: "failed" }), false);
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
    const { candidate } = await planned({
      purchase: { status: "Refunded" },
      stripe: { ...state, openDisputes: state.openDisputes, moneyInFlight: false },
    });
    assert.equal(candidate.group, "paid", name);
  });
});

void test("a charge that isn't over keeps the person held", async () => {
  const flight = async (more: Record<string, unknown>, when = "2026-07-01T00:00:00Z") =>
    (await askStripe({ charges: [charge("2026-02-01T00:00:00Z", null), charge(when, null, more)] }))
      .state.moneyInFlight;
  const before = "2026-03-01T00:00:00Z";
  assert.equal(
    await flight({ paid: false, status: "pending" }),
    true,
    "a debit since the deletion",
  );
  assert.equal(await flight({ paid: false, status: "pending" }, before), true, "one from before");
  assert.equal(await flight({ captured: false }, before), true, "authorized, not captured");
  assert.equal(await flight({ status: "brand_new" }, before), true, "a state we don't know");
  assert.equal(await flight({ status: undefined }, before), true, "a state nobody read");
  assert.equal(await flight({ captured: undefined }, before), true, "a capture nobody read");
  assert.equal(await flight({ paid: false, status: "failed" }), false, "one that failed");
  assert.equal(await flight({ captured: false, refunded: true }, before), false, "one let go");
  const guest = charge("2026-07-01T00:00:00Z", null, {
    customer: null,
    paid: false,
    status: "pending",
    receipt_email: "preaxiom@example.invalid",
  });
  assert.equal((await askStripe({ guests: [guest] })).state.moneyInFlight, true, "as a guest");
});

const intent = (status: string | null) => ({ payment_intents: [{ id: "pi_x", status }] });
void test("invoices and payments that aren't over are read for whoever is about to be cleared, and nobody else", async () => {
  // In this order, each about a later step than the one before.
  const all = ["invoices draft", "invoices open", "payment_intents", "charges"];
  const clean = await askStripe();
  assert.deepEqual(clean.lateReads, all);
  assert.equal(clean.state.moneyInFlight, false);
  const found: Record<string, Record<string, unknown>[]>[] = [
    { "invoices open": [{ id: "in_x", status: "open" }] },
    { "invoices draft": [{ id: "in_x", status: "draft" }] },
    ...["processing", "requires_capture", "requires_action", "brand_new", null].map(intent),
  ];
  await sequence(found, async (unfinished) =>
    assert.equal(
      (await askStripe({ unfinished })).state.moneyInFlight,
      true,
      JSON.stringify(unfinished),
    ),
  );
  const beside = { facts: { newerRailsAccounts: [unused] } };
  assert.deepEqual((await askStripe(beside)).lateReads, all, "beside an unused newer account");
  const invoiced = { "invoices open": [{ id: "in_x", status: "open" }] };
  assert.equal((await askStripe({ ...beside, unfinished: invoiced })).state.moneyInFlight, true);
  // Over, or left behind at a checkout: the person would have to start again.
  await sequence(
    ["succeeded", "canceled", "requires_payment_method", "requires_confirmation"],
    async (status) =>
      assert.equal(
        (await askStripe({ unfinished: intent(status) })).state.moneyInFlight,
        false,
        status,
      ),
  );
  // Paid while we were reading: its invoice and its payment are over by then.
  const late = await askStripe({ lateCharges: [charge(new Date().toISOString(), null)] });
  assert.equal(late.state.moneyInFlight, true, "a charge that wasn't there before");
  await sequence(all, async (name) => {
    const { state } = await askStripe({ unfinished: { [name]: "fails" } });
    assert.equal(state.moneyInFlight, undefined, `${name} refused`);
    assert.equal(state.complete, true, "and nothing else changes");
    assert.deepEqual(state.coverageGaps, []);
  });
  const others: [string, Parameters<typeof askStripe>[0]][] = [
    ["no payment", { charges: [] }],
    ["a live plan", { subscription: "active" }],
    ["a payment since the deletion", { charges: [charge("2026-07-01T00:00:00Z", null)] }],
    ["an open dispute", { disputes: [{ status: "under_review", customer: "cus_x" }] }],
    ["disputes nobody could read", { disputes: "fails" }],
    ["an incomplete answer", { facts: { coverage: "partial" } }],
    [
      "a newer account somebody used",
      { facts: { newerRailsAccounts: [{ ...unused, neverUsed: false }] } },
    ],
  ];
  await sequence(others, async ([name, input]) =>
    assert.deepEqual((await askStripe(input)).lateReads, [], name),
  );
});

void test("money on its way holds whoever has it, also without an earlier payment", async () => {
  const oldPurchase = { createdAt: "2019-05-04 10:00:00.000" };
  const others: [string, Case][] = [
    ["no payment at all", { stripe: { earlierCharges: [] } }],
    ["all of it refunded", { purchase: { status: "Refunded" }, stripe: { earlierCharges: [] } }],
    [
      "all of it over a year old",
      {
        purchase: oldPurchase,
        stripe: { earlierCharges: [{ ...COURSE, at: time("2019-05-04T10:00:00Z") }] },
      },
    ],
  ];
  await sequence(others, async ([name, { purchase, stripe }]) => {
    const group = async (moneyInFlight: boolean | undefined) => {
      const { candidate } = await planned({
        purchase: purchase ?? { status: "Refunded" },
        stripe: { ...stripe, recentPaid: false, moneyInFlight },
      });
      assert.equal(candidate.clearedDespiteEarlierPayment, undefined, name);
      return candidate.group;
    };
    assert.equal(await group(true), "paid", name);
    assert.equal(await group(false), "delete", name);
    // Not looked for isn't a yes, so it changes nothing for the others.
    assert.equal(await group(undefined), "delete", name);
  });
  // The same from Stripe's answer on.
  const { state } = await askStripe({
    charges: [charge("2026-07-01T00:00:00Z", null, { paid: false, status: "pending" })],
  });
  assert.equal(state.recentPaid, false);
  const { candidate } = await planned({ purchase: { status: "Refunded" }, stripe: state });
  assert.equal(candidate.group, "paid");
});

void test("a plan started and ended after the deletion is a return, from Stripe's answer on", async () => {
  const { state } = await askStripe({ subscribedAt: "2026-07-01T00:00:00Z" });
  assert.equal(state.live, 0);
  assert.equal(state.latest, time("2026-07-01T00:00:00Z"));
  const { candidate } = await planned({ purchase: { status: "Refunded" }, stripe: state });
  assert.equal(candidate.group, "returned");
  assert.equal(candidate.clearedDespiteEarlierPayment, undefined);
});

void test("a paused or incomplete plan at Stripe leaves the answer incomplete, which always holds", async () => {
  await sequence(["paused", "incomplete", "brand_new"], async (subscription) => {
    const { state, lateReads } = await askStripe({ subscription });
    assert.equal(state.live, 0, subscription);
    assert.equal(state.complete, false, subscription);
    assert.deepEqual(lateReads, [], subscription);
    const { candidate } = await planned({
      purchase: { status: "Refunded" },
      stripe: { ...state, openDisputes: 0, paidSinceErasure: false, moneyInFlight: false },
    });
    assert.equal(candidate.group, "paid", subscription);
    // Also without any payment, so the open question alone is enough.
    const unpaid = await askStripe({ subscription, charges: [] });
    assert.equal(unpaid.state.recentPaid, false);
    const alone = await planned({ purchase: { status: "Refunded" }, stripe: unpaid.state });
    assert.equal(alone.candidate.group, "held: unresolved coverage", subscription);
    assert.deepEqual(alone.candidate.blockers, ["Stripe evidence missing"], subscription);
  });
  const ended = await askStripe({ charges: [] });
  const { candidate } = await planned({ purchase: { status: "Refunded" }, stripe: ended.state });
  assert.equal(candidate.group, "delete", "the same person with an ended plan");
});

void test("a native request never gets the mark", async () => {
  const { candidate } = await planned({ facts: { authoritySource: "cb-native-request" } });
  assert.equal(candidate.clearedDespiteEarlierPayment, undefined);
});

void test("a deletion date without its source says so", async () => {
  const { target } = await planned({ facts: { authoritySource: undefined } });
  assert.equal(target.clearedDespiteEarlierPayment?.deletionSource, "unknown");
});

void test("a guest's charge that settles between two scans counts as paid", async () => {
  const { facts } = await person();
  const email = "preaxiom@example.invalid";
  const guestLedger = createGuestLedger();
  const guest = (id: string, more: Record<string, unknown>) =>
    charge(new Date().toISOString(), null, { id, customer: null, ...more });
  const pending = { paid: false, status: "pending" };
  const scan = async (rows: Record<string, unknown>[]) =>
    (
      await readStripe({
        key: "synthetic",
        hmacKey: key,
        asOf: AS_OF,
        onFault: () => {},
        wait: async () => {},
        guestLedger,
        identities: [
          {
            id: "synthetic",
            hmac: await suppressionHmac(email, key),
            emails: [email],
            customerIds: [],
            rails: facts,
          },
        ],
        http: async (raw) =>
          page(
            new URL(raw instanceof Request ? raw.url : raw).pathname === "/v1/charges" ? rows : [],
          ),
      })
    ).get("synthetic");
  const counts = () => {
    const { unattributedPaidGuestCharges, unattributedPendingGuestCharges } =
      guestLedgerDiagnostics(guestLedger);
    return [unattributedPaidGuestCharges, unattributedPendingGuestCharges];
  };
  const first = await scan([
    guest("ch_mine", { ...pending, receipt_email: email }),
    guest("ch_nobody", pending),
    guest("ch_failing", pending),
    guest("ch_named_later", pending),
  ]);
  assert.equal(first?.moneyInFlight, true);
  assert.equal(first?.paidSinceErasure, false);
  assert.deepEqual(counts(), [0, 3], "without an address they count apart");
  const second = await scan([
    guest("ch_mine", { receipt_email: email }),
    guest("ch_nobody", {}),
    guest("ch_failing", { paid: false, status: "failed" }),
    guest("ch_named_later", { ...pending, receipt_email: "other@example.invalid" }),
  ]);
  assert.equal(second?.paidSinceErasure, true);
  assert.equal(second?.moneyInFlight, undefined);
  assert.equal(guestLedger.matches.get("synthetic")?.length, 1);
  assert.deepEqual(counts(), [1, 0]);
});

void test("the deletion's time means the same in every time zone, also without a zone in it", async () => {
  const zone = process.env["TZ"];
  const paid = async (when: string) =>
    (
      await askStripe({
        facts: { erasureAt: "2026-05-01 10:00:00" },
        charges: [charge(when, null)],
      })
    ).state;
  try {
    await sequence(["America/Los_Angeles", "Asia/Kolkata", "UTC"], async (name) => {
      process.env["TZ"] = name;
      assert.equal((await paid("2026-05-01T13:00:00Z")).paidSinceErasure, true, name);
      const earlier = await paid("2026-05-01T07:00:00Z");
      assert.equal(earlier.paidSinceErasure, false, name);
      assert.equal(earlier.earlierCharges?.length, 1, name);
    });
  } finally {
    if (zone === undefined) delete process.env["TZ"];
    else process.env["TZ"] = zone;
  }
});

void test("an incomplete answer never says that nothing was paid since", async () => {
  const { state } = await askStripe({ facts: { coverage: "partial" } });
  assert.equal(Object.hasOwn(state, "paidSinceErasure"), false);
  assert.equal(Object.hasOwn(state, "moneyInFlight"), false);
});
