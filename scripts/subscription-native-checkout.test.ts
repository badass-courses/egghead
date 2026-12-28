import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECKOUT_SESSION_SECONDS } from "../packages/core/src/checkout-session";
import { subscriptionCheckoutEnabled } from "../apps/web/src/subscriptions/configuration";
import { assertEggheadSubscriptionTenant } from "../apps/web/src/subscriptions/tenant";
import { resolveBillingSignal } from "../apps/web/src/subscriptions/billing-signals";
import { initialCheckoutState } from "../apps/web/src/subscriptions/checkout-state";
import {
  reconcileBilling,
  removeSubscriptionSeat,
  subscriptionAvailableSeats,
  subscriptionBeneficiaries,
  type SubscriptionSnapshot,
} from "../apps/web/src/subscriptions/lifecycle";

await test("team checkout assigns the buyer exactly one of five seats across duplicate and older initial events", () => {
  const snapshot: SubscriptionSnapshot = {
    stripeSubscriptionId: "sub_fixture",
    status: "active",
    seats: 5,
    currentPeriodEnd: 5000,
    initialKind: "team",
    event: { id: "evt_fixture", createdAt: 100, observedAt: 100, kind: "checkout" },
  };
  const initial = initialCheckoutState("buyer_fixture", snapshot, 1000);
  const reconciled = reconcileBilling(initial, snapshot);
  assert.equal(reconciled.status, "applied");
  const duplicate = reconcileBilling(reconciled.state, snapshot);
  assert.equal(duplicate.status, "unchanged");
  const older = reconcileBilling(duplicate.state, {
    ...snapshot,
    event: { id: "evt_older", createdAt: 99, observedAt: 99, kind: "subscription_update" },
  });
  assert.equal(older.status, "unchanged");
  assert.deepEqual(subscriptionBeneficiaries(older.state, 2000), ["buyer_fixture"]);
  assert.equal(subscriptionAvailableSeats(older.state, 2000), 4);
  const release = removeSubscriptionSeat(older.state, "buyer_fixture", "buyer_fixture");
  assert.equal(release.status, "owner");
  assert.deepEqual(release.state.assignments, older.state.assignments);
});

await test("one-seat checkout counts its buyer once and leaves no spare seats", () => {
  const snapshot: SubscriptionSnapshot = {
    stripeSubscriptionId: "sub_individual",
    status: "active",
    seats: 1,
    currentPeriodEnd: 6000,
    event: { id: "evt_one", kind: "checkout", createdAt: 100, observedAt: 1000 },
  };
  const initial = initialCheckoutState("buyer", snapshot, 1000);
  const applied = reconcileBilling(initial, snapshot);
  assert.equal(applied.state.kind, "individual");
  assert.deepEqual(subscriptionBeneficiaries(applied.state, 2000), ["buyer"]);
  assert.equal(applied.state.assignments.length, 1);
  assert.equal(subscriptionAvailableSeats(applied.state, 2000), 0);
});

await test("only app-born checkout metadata supplies a bounded row-creation window", async () => {
  const { normalizeStripeBillingSnapshot } =
    await import("../apps/web/src/subscriptions/stripe-billing");
  const raw = {
    id: "sub_fixture",
    status: "active",
    created: 100,
    metadata: { egghead_owner: "cb", organizationId: "org", userId: "buyer" },
    items: { data: [{ quantity: 1, current_period_end: 6000 }] },
  };
  const event = {
    id: "evt_created",
    createdAt: 100,
    observedAt: 100000,
    kind: "subscription_update",
  } as const;
  assert.equal(normalizeStripeBillingSnapshot(raw, event).checkoutCreatedAt, 100);
  assert.equal(
    normalizeStripeBillingSnapshot({ ...raw, metadata: {} }, event).checkoutCreatedAt,
    undefined,
  );
});

await test("checkout flag is exact, default off and independent of the imported grant flag", () => {
  for (const flag of [undefined, "0", "true", "false"]) {
    assert.equal(
      subscriptionCheckoutEnabled({
        EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: flag,
        EGGHEAD_GRANT_WRITER_ENABLED: "1",
      }),
      false,
    );
  }
  assert.equal(
    subscriptionCheckoutEnabled({
      EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
      EGGHEAD_GRANT_WRITER_ENABLED: "0",
    }),
    true,
  );
});

await test("tenant accepts catalogue membership and vetoes conflicting customer or product metadata", async () => {
  const raw = {
    customer: "cus_fixture",
    items: { data: [{ price: { id: "price_fixture", product: "prod_fixture" } }] },
  };
  const catalogue = { products: ["prod_fixture"], prices: [] };
  await assertEggheadSubscriptionTenant(
    raw,
    async () => ({ metadata: { site: "egghead.io" } }),
    catalogue,
  );
  await Promise.all(
    ["customers", "products"].map((veto) =>
      assert.rejects(
        assertEggheadSubscriptionTenant(
          raw,
          async (resource) => ({
            metadata: { site: resource === veto ? "another-property" : "egghead.io" },
          }),
          catalogue,
        ),
        { code: "not-egghead" },
      ),
    ),
  );
  await assert.rejects(
    assertEggheadSubscriptionTenant(
      { ...raw, metadata: { site: "another-property" } },
      async () => assert.fail("A foreign subscription needs no more reads"),
      catalogue,
    ),
    { code: "not-egghead" },
  );
  let reads = 0;
  await assert.rejects(
    assertEggheadSubscriptionTenant(
      raw,
      async () => {
        reads++;
        return {};
      },
      { products: [], prices: [] },
    ),
    { code: "not-egghead" },
  );
  assert.equal(reads, 0, "metadata cannot establish a tenant outside the catalogue");
});

for (const type of [
  "invoice.paid",
  "invoice.payment_succeeded",
  "customer.subscription.created",
] as const) {
  void test(`${type} resolves the subscription without a charge lookup`, async () => {
    const object =
      type === "customer.subscription.created"
        ? { id: "sub_fixture", customer: "cus_fixture" }
        : {
            id: "in_fixture",
            customer: "cus_fixture",
            parent: { subscription_details: { subscription: "sub_fixture" } },
          };
    const signal = await resolveBillingSignal(
      { id: "evt_fixture", type, created: 100, data: { object } },
      {
        invoices: {
          retrieve: async () => {
            throw new Error("unexpected invoice read");
          },
        },
        charges: {
          retrieve: async () => {
            throw new Error("unexpected charge read");
          },
        },
      },
    );
    assert.equal(signal.stripeSubscriptionId, "sub_fixture");
    assert.equal(signal.stripeCustomerId, "cus_fixture");
  });
}

const { paidTeam, testQuote } = await import("./team-checkout-fixture");
const { verifyTeamPurchase } = await import("../apps/web/src/subscriptions/team-fulfillment");
const { normalizeStripeBillingSnapshot: normalizeTeam } =
  await import("../apps/web/src/subscriptions/stripe-billing");

for (const signedIn of [false, true]) {
  void test(`team order binds original line, invoice and buyer (signed in ${signedIn})`, () => {
    for (const cadence of ["monthly", "quarterly", "annual"] as const)
      for (const quantity of [2, 5, 100]) {
        const actor = signedIn ? { userId: "buyer", organizationId: "personal" } : undefined;
        const {
          signed,
          expanded,
          snapshot,
          quote,
          session,
          invoice,
          line,
          item,
          customer,
          subscription,
        } = paidTeam(testQuote(cadence, quantity), actor);
        const check = (patch: object) =>
          verifyTeamPurchase(signed, snapshot, { ...expanded, ...patch });
        assert.deepEqual(check({}).receipt.quote, quote);
        assert.equal(
          normalizeTeam(subscription, snapshot.event).checkoutCreatedAt,
          subscription.created,
        );
        assert.throws(
          () =>
            normalizeTeam(
              { ...subscription, items: { data: [{ price: item.price }] } },
              snapshot.event,
            ),
          { code: "unsupported-stripe-shape" },
        );
        const metadata = session.metadata;
        if (!actor)
          assert.equal(
            normalizeTeam(
              { ...subscription, metadata: { ...metadata, orderKey: "bad" } },
              snapshot.event,
            ).checkoutCreatedAt,
            undefined,
          );
        const patches = [
          { currency: "eur" },
          { amount_total: 0 },
          { amount_subtotal: 1 },
          { payment_method_types: ["card", "link"] },
          { allow_promotion_codes: true },
          { discounts: [{}] },
          { status: "open" },
          { payment_status: "unpaid" },
          { invoice: { ...invoice, id: "wrong" } },
          { invoice: { ...invoice, amount_paid: 1 } },
          { invoice: { ...invoice, status: "open" } },
          { invoice: { ...invoice, lines: { ...invoice.lines, has_more: true } } },
          { invoice: { ...invoice, subscription: "other" } },
          { line_items: { has_more: true, data: [line] } },
          { line_items: { has_more: false, data: [line, line] } },
          ...[undefined, 1, 0, 101, 2.5, "5", null].map((value) => ({
            line_items: { has_more: false, data: [{ ...line, quantity: value }] },
          })),
          {
            line_items: {
              has_more: false,
              data: [{ ...line, price: { ...line.price, id: "price_changed" } }],
            },
          },
          {
            subscription: {
              ...subscription,
              items: { has_more: false, data: [{ ...item, quantity: undefined }] },
            },
          },
          ...[
            { egghead_discount: "" },
            { quantity: "1" },
            { bulk: "false" },
            { egghead_team: "unknown" },
            { orderKey: "wrong" },
            { priceId: "other" },
            { userId: "wrong" },
            { country: "CA" },
          ].flatMap((change) => [
            { metadata: { ...metadata, ...change } },
            { subscription: { ...subscription, metadata: { ...metadata, ...change } } },
          ]),
          ...[
            { client_id: "legacy" },
            { site: "other" },
            { egghead_owner_timeline: "rails@0" },
            { egghead_owner_generation: "2" },
            { userId: "other" },
          ].map((change) => ({
            customer: { ...customer, metadata: { ...customer.metadata, ...change } },
          })),
        ];
        for (const patch of patches)
          assert.throws(() => check(patch), { code: "checkout-buyer-unverified" });
        assert.throws(() => verifyTeamPurchase({ ...signed, metadata: {} }, snapshot, expanded), {
          code: "checkout-buyer-unverified",
        });
      }
  });
}

await test("Builder's exact team checkout parameters pass the signed and guest paid reader", async () => {
  const { hostedTeamCheckout } = await import("@egghead/core/membership-offer");
  const { teamEvidence } = await import("../apps/web/src/subscriptions/team-fulfillment");
  const { teamCheckoutRequest } = await import("../apps/web/src/subscriptions/builder-payments");
  const { pinPaymentOrder, paymentKeys } =
    await import("../apps/web/src/subscriptions/team-attempt");
  const { randomUUID } = await import("node:crypto");
  for (const interval of ["monthly", "quarterly", "annual"] as const)
    for (const quantity of [2, 5, 100])
      for (const signedIn of [true, false]) {
        const quote = { ...testQuote(interval, quantity), mode: "live" } as const;
        const actor = signedIn ? { userId: "buyer", organizationId: "org" } : undefined;
        const attempt = {
          startedAt: new Date(),
          identityHmac: "synthetic",
          userId: actor?.userId ?? null,
          intentId: randomUUID(),
          attempt: 3,
          pin: pinPaymentOrder({ kind: "team", quote }, randomUUID()),
        };
        const fixture = paidTeam(quote, actor, actor ? attempt.pin.id : attempt.intentId);
        const { session, customer, subscription, invoice, snapshot, line } = fixture;
        const start = {
          attempt,
          requestOrigin: "https://egghead-web.vercel.app",
          buyer: actor ? { ...actor, customerId: customer.id } : { email: customer.email },
        };
        const input = {
          ...teamCheckoutRequest(start),
          expiresAt: Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_SECONDS,
        };
        assert.deepEqual({ ...teamCheckoutRequest(start), expiresAt: input.expiresAt }, input);
        assert.equal(
          paymentKeys(attempt).checkout,
          input.action === "team-checkout"
            ? "egghead-subscription-checkout:" + input.attempt
            : "egghead-signup-checkout:" + input.signupIntentId + ":" + input.attempt,
        );
        const params = hostedTeamCheckout(input, customer.id);
        assert.deepEqual(params.metadata, session.metadata);
        assert.deepEqual(params.subscription_data.metadata, subscription.metadata);
        assert.deepEqual(params.line_items, [{ price: quote.pinnedPrice, quantity }]);
        const completed = {
          ...session,
          livemode: true,
          mode: params.mode,
          customer: params.customer,
          client_reference_id: params.client_reference_id,
          metadata: params.metadata,
          payment_method_types: params.payment_method_types,
        };
        const signed = {
          ...completed,
          metadata: { egghead_team_evidence: teamEvidence(completed) },
        };
        const price = { ...line.price, livemode: true };
        const expanded = {
          ...completed,
          customer: { ...customer, livemode: true },
          subscription: {
            ...subscription,
            livemode: true,
            metadata: params.subscription_data.metadata,
            items: { has_more: false, data: [{ ...fixture.item, price }] },
          },
          invoice: {
            ...invoice,
            livemode: true,
            lines: { has_more: false, data: [{ ...invoice.lines.data[0], price }] },
          },
          line_items: { has_more: false, data: [{ ...line, price }] },
        };
        assert.deepEqual(verifyTeamPurchase(signed, snapshot, expanded).receipt.quote, quote);
        assert.throws(() =>
          teamCheckoutRequest({
            ...start,
            attempt: {
              ...attempt,
              pin: { ...attempt.pin, orderKey: "0".repeat(64) },
            },
          }),
        );
      }
});
