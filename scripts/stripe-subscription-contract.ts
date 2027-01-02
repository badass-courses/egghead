import assert from "node:assert/strict";

import {
  decideCheckoutReservation,
  readCheckoutReservation,
  subscriptionCheckoutIdempotencyKey,
} from "../apps/web/src/subscriptions/checkout-reservation";
import {
  stripeSubscriptionGrantsAccess,
  subscriptionGrantId,
} from "../apps/web/src/subscriptions/access";
import { assertCommerceWritesAllowed } from "../apps/web/src/db/local-docker";
import {
  formatMembershipCost,
  formatProductPrice,
  membershipIntervalLabel,
  stripeInvoiceDownloadUrl,
} from "../apps/web/src/subscriptions/billing";
import { subscriptionIntervalLabel } from "../apps/web/src/subscriptions/options";
import { isActiveMembershipProduct } from "../apps/web/src/subscriptions/catalog";
import {
  getStripeSubscriptionCurrentPeriodEnd,
  getStripeSubscriptionQuantity,
} from "../apps/web/src/subscriptions/stripe";
import {
  isTeamSubscription,
  subscriptionCheckoutQuantitySchema,
} from "../apps/web/src/subscriptions/team-contracts";
import {
  createTeamInviteToken,
  teamInviteMatchesEmail,
  verifyTeamInviteToken,
} from "../apps/web/src/subscriptions/team-invite-token";

type ContractCheck = {
  name: string;
  pass: true;
};

const originalEnv = {
  databaseUrl: process.env["DATABASE_URL"],
  runtime: process.env["EGGHEAD_RUNTIME"],
};

function setEnv(name: "DATABASE_URL" | "EGGHEAD_RUNTIME", value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }

  process.env[name] = value;
}

let runningCheckName: string | null = null;

function check(name: string, run: () => void): ContractCheck {
  runningCheckName = name;
  run();
  runningCheckName = null;
  return { name, pass: true };
}

try {
  const checks = [
    check("access-granting Stripe statuses remain explicit", () => {
      assert.equal(stripeSubscriptionGrantsAccess("active"), true);
      assert.equal(stripeSubscriptionGrantsAccess("trialing"), true);
      assert.equal(stripeSubscriptionGrantsAccess("past_due"), true);
      assert.equal(stripeSubscriptionGrantsAccess("canceled"), false);
      assert.equal(stripeSubscriptionGrantsAccess("unpaid"), false);
    }),
    check("Stripe entitlement IDs are deterministic", () => {
      assert.equal(
        subscriptionGrantId("sub_contract_fixture", "user_1"),
        subscriptionGrantId("sub_contract_fixture", "user_1"),
      );
      assert.notEqual(
        subscriptionGrantId("sub_contract_fixture", "user_1"),
        subscriptionGrantId("sub_contract_fixture", "user_2"),
      );
    }),
    check("one checkout attempt has one Stripe idempotency key", () => {
      const checkoutKey = subscriptionCheckoutIdempotencyKey("reservation-contract-fixture");
      assert.equal(checkoutKey, subscriptionCheckoutIdempotencyKey("reservation-contract-fixture"));
      assert.notEqual(
        checkoutKey,
        subscriptionCheckoutIdempotencyKey("another-reservation-contract-fixture"),
      );
    }),
    check("checkout attempt transitions require confirmed Stripe expiration", () => {
      const request = {
        country: "US",
        now: 1_000,
        productId: "membership",
        priceId: "monthly",
        quantity: 1,
        token: "attempt-one",
      };
      const first = decideCheckoutReservation({ ...request, current: null });
      assert.equal(first.kind, "replace");
      if (first.kind !== "replace") return;
      assert.deepEqual(readCheckoutReservation(first.reservation), first.reservation);
      assert.equal(readCheckoutReservation({ token: "invalid" }), null);
      assert.equal(first.reservation.pendingUntil, 1_120);

      assert.equal(
        decideCheckoutReservation({ ...request, current: first.reservation, now: 1_010 }).kind,
        "reuse",
      );
      assert.equal(
        decideCheckoutReservation({
          ...request,
          current: first.reservation,
          priceId: "yearly",
          now: 1_010,
        }).kind,
        "pending",
      );

      const open = { ...first.reservation, sessionId: "session-one", sessionExpiresAt: 2_000 };
      assert.deepEqual(
        decideCheckoutReservation({ ...request, current: open, priceId: "yearly", now: 1_010 }),
        { kind: "expire", sessionId: "session-one" },
      );
      const afterExpiration = decideCheckoutReservation({
        ...request,
        current: open,
        priceId: "yearly",
        now: 1_010,
        token: "attempt-two",
        confirmedExpiredSessionId: "session-one",
      });
      assert.equal(afterExpiration.kind, "replace");
      if (afterExpiration.kind === "replace") {
        assert.equal(afterExpiration.reservation.token, "attempt-two");
      }
      assert.equal(
        decideCheckoutReservation({
          ...request,
          current: open,
          priceId: "yearly",
          now: 1_010,
          confirmedExpiredSessionId: "another-session",
        }).kind,
        "expire",
      );
      assert.equal(
        decideCheckoutReservation({ ...request, current: open, now: 2_000 }).kind,
        "replace",
      );
      assert.equal(
        decideCheckoutReservation({
          ...request,
          current: { ...open, version: undefined },
          now: 1_010,
        }).kind,
        "expire",
      );
    }),
    check("Stripe subscription period parsing uses the latest item period", () => {
      assert.equal(
        getStripeSubscriptionCurrentPeriodEnd({
          current_period_end: 300,
          items: { data: [{ current_period_end: 400 }] },
        }),
        300,
      );
      assert.equal(
        getStripeSubscriptionCurrentPeriodEnd({
          items: {
            data: [{ current_period_end: 200 }, {}, { current_period_end: 400 }],
          },
        }),
        400,
      );
      assert.equal(getStripeSubscriptionCurrentPeriodEnd({}), null);
    }),
    check("team subscription quantities remain bounded and explicit", () => {
      assert.equal(subscriptionCheckoutQuantitySchema.parse("1"), 1);
      assert.equal(subscriptionCheckoutQuantitySchema.parse("25"), 25);
      assert.throws(() => subscriptionCheckoutQuantitySchema.parse("0"));
      assert.throws(() => subscriptionCheckoutQuantitySchema.parse("101"));
      assert.equal(getStripeSubscriptionQuantity({ items: { data: [{ quantity: 8 }] } }), 8);
      assert.equal(getStripeSubscriptionQuantity({ items: { data: [{}] } }), 1);
      assert.equal(isTeamSubscription({ ownerId: "owner_1", seats: 2 }), true);
      assert.equal(isTeamSubscription({ ownerId: "owner_1", seats: 1 }), false);
      assert.equal(
        isTeamSubscription({ ownerId: "owner_1", seats: 1, membershipKind: "team" }),
        true,
      );
      assert.equal(
        isTeamSubscription({ ownerId: "owner_1", seats: 4, membershipKind: "individual" }),
        false,
      );
    }),
    check("team invite links are signed and optionally email-scoped", () => {
      const genericToken = createTeamInviteToken("subscription_contract_fixture", null);
      const genericPayload = verifyTeamInviteToken(genericToken);
      assert.ok(genericPayload);
      assert.equal(genericPayload.subscriptionId, "subscription_contract_fixture");
      assert.equal(teamInviteMatchesEmail(genericPayload, "anyone@example.test"), true);

      const scopedToken = createTeamInviteToken(
        "subscription_contract_fixture",
        null,
        "invitee@example.test",
      );
      const scopedPayload = verifyTeamInviteToken(scopedToken);
      assert.ok(scopedPayload);
      assert.equal(teamInviteMatchesEmail(scopedPayload, "INVITEE@example.test"), true);
      assert.equal(teamInviteMatchesEmail(scopedPayload, "someone-else@example.test"), false);
      assert.equal(verifyTeamInviteToken(`${scopedToken}tampered`), null);
    }),
    check("membership billing details are customer-readable", () => {
      assert.equal(membershipIntervalLabel("month", 1), "Monthly");
      assert.equal(membershipIntervalLabel("year", 1), "Yearly");
      assert.equal(membershipIntervalLabel("month", 3), "Every 3 months");
      assert.equal(membershipIntervalLabel(null, null), "Recurring");
      assert.equal(formatMembershipCost(2_000, "usd", 1), "$20.00");
      assert.equal(formatMembershipCost(2_000, "usd", 3), "$60.00");
      assert.equal(formatMembershipCost(2_000, "jpy", 1), "¥2,000");
      assert.equal(formatMembershipCost(500, "isk", 1), "ISK 5");
      assert.equal(formatMembershipCost(500, "ugx", 1), "UGX 5");
      assert.equal(formatMembershipCost(149_000, "huf", 1), "HUF 1,490");
      assert.equal(formatMembershipCost(5_250, "kwd", 2), "KWD 10.500");
      assert.equal(formatMembershipCost(500, "no code", 1), null);
    }),
    check("CourseBuilder product prices use major currency units", () => {
      assert.equal(formatProductPrice(20, "usd"), "$20");
      assert.equal(formatProductPrice(150, "usd"), "$150");
      assert.equal(formatProductPrice(20.5, "usd"), "$20.50");
    }),
    check("subscription options use active membership products", () => {
      const activeMembership = {
        fields: { billingInterval: "month" as const },
        price: { status: 1 },
        status: 1,
        type: "membership" as const,
      };

      assert.equal(isActiveMembershipProduct(activeMembership), true);
      assert.equal(isActiveMembershipProduct({ ...activeMembership, status: 0 }), false);
      assert.equal(isActiveMembershipProduct({ ...activeMembership, type: "self-paced" }), false);
      assert.equal(isActiveMembershipProduct({ ...activeMembership, price: { status: 0 } }), false);
      assert.equal(
        isActiveMembershipProduct({ ...activeMembership, fields: { billingInterval: null } }),
        false,
      );
      assert.equal(subscriptionIntervalLabel("month"), "Monthly");
      assert.equal(subscriptionIntervalLabel("year"), "Yearly");
    }),
    check(
      "membership discovery supports offered recurring prices without a product interval",
      () => {
        const quarterlyPrice = {
          status: 1,
          fields: {
            stripe: {
              active: true,
              supported: true,
              recurring: { interval: "month", intervalCount: 3 },
            },
            offer: { offered: true },
          },
        };
        const membership = {
          fields: {},
          prices: [quarterlyPrice],
          status: 1,
          type: "membership" as const,
        };
        assert.equal(isActiveMembershipProduct(membership), true);
        assert.equal(
          isActiveMembershipProduct({ ...membership, prices: [{ ...quarterlyPrice, status: 0 }] }),
          false,
        );
        assert.equal(
          isActiveMembershipProduct({
            ...membership,
            prices: [
              {
                ...quarterlyPrice,
                fields: { ...quarterlyPrice.fields, offer: { offered: false } },
              },
            ],
          }),
          false,
        );
        assert.equal(
          isActiveMembershipProduct({
            ...membership,
            prices: [
              {
                ...quarterlyPrice,
                fields: {
                  ...quarterlyPrice.fields,
                  stripe: { ...quarterlyPrice.fields.stripe, recurring: null },
                },
              },
            ],
          }),
          false,
        );
      },
    ),
    check("invoice downloads only use secure Stripe URLs", () => {
      assert.equal(
        stripeInvoiceDownloadUrl("https://pay.stripe.com/invoice/acct_test/pdf"),
        "https://pay.stripe.com/invoice/acct_test/pdf",
      );
      assert.equal(stripeInvoiceDownloadUrl("http://pay.stripe.com/invoice/test"), null);
      assert.equal(stripeInvoiceDownloadUrl("not-a-url"), null);
      assert.equal(stripeInvoiceDownloadUrl(null), null);
    }),
    check("commerce writes require local Docker or production PlanetScale", () => {
      setEnv("DATABASE_URL", "mysql://root:root@127.0.0.1:3307/coursebuilder_test");
      setEnv("EGGHEAD_RUNTIME", "local");
      assert.equal(assertCommerceWritesAllowed().commerceWritesAllowed, true);

      setEnv("DATABASE_URL", "mysql://user:password@aws.connect.psdb.cloud/egghead");
      setEnv("EGGHEAD_RUNTIME", "beta");
      assert.throws(() => assertCommerceWritesAllowed());

      setEnv("EGGHEAD_RUNTIME", "production");
      assert.equal(assertCommerceWritesAllowed().commerceWritesAllowed, true);
    }),
  ];

  console.log(JSON.stringify({ ok: true, checks }));
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      check: runningCheckName ?? "stripe subscription contract",
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
} finally {
  setEnv("DATABASE_URL", originalEnv.databaseUrl);
  setEnv("EGGHEAD_RUNTIME", originalEnv.runtime);
}
