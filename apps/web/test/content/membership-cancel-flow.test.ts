import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { FixedMessageError } from "../../src/subscriptions/alerts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getMembershipBillingPortalUrl,
  getMembershipBillingSummary,
} from "../../src/subscriptions/billing";

// Stripe's portal shows no cancel button on a past_due plan while it can still
// take a payment (customer portal limitations), so billing offers the
// subscription_cancel deep link; and an adopted Rails team's owner, whose
// customer carries no membership tag, goes to the builder's adopted portal.
const api = vi.hoisted(() => ({
  provider: vi.fn(),
  portal: vi.fn(),
  direct: vi.fn(),
  adopted: vi.fn(),
  guest: vi.fn(),
  owns: vi.fn(async (_plan: object, _db: object) => true),
  row: vi.fn(),
  pool: { execute: vi.fn() },
}));
vi.mock("../../src/subscriptions/status", () => ({ getBillingSubscriptionForUser: api.row }));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({
    query: {
      merchantSubscription: {
        findFirst: async () => ({ identifier: "sub_fixture", merchantCustomerId: "buyer" }),
      },
      merchantCustomer: { findFirst: async () => ({ identifier: "cus_fixture" }) },
    },
  }),
}));
vi.mock("../../src/db/local-docker", () => ({ getEggheadMysqlPool: () => api.pool }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getMembershipStripeProvider: api.provider,
  getSiteUrl: () => "https://egghead-web.vercel.app",
}));
vi.mock("../../src/subscriptions/pilot", () => ({
  membershipPortal: api.portal,
  openPortalSession: api.direct,
}));
vi.mock("../../src/subscriptions/adopted-portal", () => ({ adoptedOwnerPortal: api.adopted }));
// The real routing rule, with the guest portal itself stubbed.
vi.mock("../../src/subscriptions/guest-portal", async (actual) => ({
  ...(await actual<typeof import("../../src/subscriptions/guest-portal")>()),
  guestOwnerPortal: api.guest,
  ownsNativePlan: api.owns,
}));
const guestStamp = { signup: "native", signup_intent_id: "6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d" };

const adoptedFields = {
  ownerId: "buyer",
  handover: {
    state: "adopted",
    source: "rails_account_subscription",
    sourceId: "41",
    organizationId: "org_synthetic",
    adoptedAt: 1,
    releasedAt: null,
    closedGrants: [{ id: "grant_synthetic", userId: null }],
    clearedMemberships: [],
  },
};

function member(plan: Record<string, unknown> = {}, fields: unknown = { ownerId: "buyer" }) {
  const adapter = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const fallback = vi.fn(async () => "https://billing.stripe.com/p/session/plain");
  Object.assign(adapter, {
    getSubscription: async () => ({
      id: "sub_fixture",
      customer: "cus_fixture",
      status: "past_due",
      cancel_at_period_end: false,
      ...plan,
    }),
    getBillingPortalUrl: fallback,
  });
  api.provider.mockReturnValue({ options: { paymentsAdapter: adapter } });
  api.row.mockResolvedValue({ merchantSubscriptionId: "local-plan", fields });
  return { adapter, fallback };
}
const production = () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "1");
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("membership cancel flow", () => {
  it("sends a production member's cancel to the builder portal's cancel flow", async () => {
    production();
    const { adapter } = member({ status: "past_due" });
    api.portal.mockResolvedValue("https://billing.stripe.com/p/session/cancel");
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBe(
      "https://billing.stripe.com/p/session/cancel",
    );
    expect(api.portal).toHaveBeenCalledWith(
      adapter.stripe,
      "cus_fixture",
      "sub_fixture",
      "buyer",
      "cancel",
      expect.any(Function),
    );
    expect(api.adopted).not.toHaveBeenCalled();
  });

  it.each([undefined, "cancel" as const])(
    "sends an adopted team's owner to the adopted portal (flow %s)",
    async (flow) => {
      production();
      member({ status: "past_due" }, adoptedFields);
      api.adopted.mockResolvedValue("https://billing.stripe.com/p/session/adopted");
      await expect(getMembershipBillingPortalUrl("buyer", flow)).resolves.toBe(
        "https://billing.stripe.com/p/session/adopted",
      );
      expect(api.adopted).toHaveBeenCalledWith(
        {
          userId: "buyer",
          customerId: "cus_fixture",
          subscriptionId: "sub_fixture",
          fields: adoptedFields,
          flow,
        },
        api.pool,
      );
      expect(api.portal).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "cancel" as const])(
    "sends a guest buyer's plan to the guest portal (flow %s)",
    async (flow) => {
      production();
      member({ status: "past_due", metadata: guestStamp });
      api.guest.mockResolvedValue("https://billing.stripe.com/p/session/guest");
      await expect(getMembershipBillingPortalUrl("buyer", flow)).resolves.toBe(
        "https://billing.stripe.com/p/session/guest",
      );
      expect(api.guest).toHaveBeenCalledWith(
        {
          userId: "buyer",
          customerId: "cus_fixture",
          subscriptionId: "sub_fixture",
          planMetadata: guestStamp,
          ...(flow ? { flow } : {}),
        },
        api.pool,
      );
      expect(api.adopted).not.toHaveBeenCalled();
      expect(api.portal).not.toHaveBeenCalled();
    },
  );

  it("sends an adopted row to the adopted portal even with a guest stamp, and a stamp with a userId to the regular portal", async () => {
    production();
    api.adopted.mockResolvedValue("https://billing.stripe.com/p/session/adopted");
    member({ metadata: guestStamp }, adoptedFields);
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBe(
      "https://billing.stripe.com/p/session/adopted",
    );
    expect(api.guest).not.toHaveBeenCalled();
    api.portal.mockResolvedValue("https://billing.stripe.com/p/session/plain");
    member({ metadata: { ...guestStamp, userId: "buyer" } });
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBe(
      "https://billing.stripe.com/p/session/plain",
    );
    expect(api.guest).not.toHaveBeenCalled();
    expect(api.portal).toHaveBeenCalledOnce();
  });

  it("opens no page for a team handed back to Rails that the import doesn't name", async () => {
    production();
    member(
      {},
      {
        ...adoptedFields,
        handover: { ...adoptedFields.handover, state: "released", releasedAt: 2 },
      },
    );
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBeNull();
    expect(api.adopted).not.toHaveBeenCalled();
    expect(api.portal).not.toHaveBeenCalled();
  });

  it.each([
    ["a scheduled cancel", { cancel_at_period_end: true }],
    ["a canceled plan", { status: "canceled" }],
    // The cancel flow cancels immediately; these cancel in the regular portal.
    ["an active plan", { status: "active" }],
    ["a trialing plan", { status: "trialing" }],
  ])("offers no cancel flow for %s", async (_, plan) => {
    production();
    member(plan);
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBeNull();
    expect(api.portal).not.toHaveBeenCalled();
  });

  // Their first plan was bought signed out and has ended; the second names the user.
  // The customer still doesn't, so Manage and Cancel ask our own rows who owns it.
  it.each([undefined, "cancel" as const])(
    "lets the portal ask our rows who owns the plan (flow %s)",
    async (flow) => {
      production();
      member({ status: "past_due", metadata: { userId: "buyer" } });
      await getMembershipBillingPortalUrl("buyer", flow);
      const ask: unknown = api.portal.mock.calls[0]?.[5];
      expect(typeof ask === "function" && (await ask())).toBe(true);
      expect(api.owns).toHaveBeenCalledWith(
        { userId: "buyer", customerId: "cus_fixture", subscriptionId: "sub_fixture" },
        api.pool,
      );
    },
  );

  // Only the production writer runs the adopted and teammate checks and pins the
  // cancel profile, so nothing else may open the cancel flow.
  it.each([
    ["a member", { ownerId: "buyer" }],
    ["an adopted team", adoptedFields],
  ])("refuses the cancel flow for %s outside the production writer", async (_, fields) => {
    const { fallback } = member({ status: "past_due" }, fields);
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBeNull();
    expect(api.direct).not.toHaveBeenCalled();
    expect(api.portal).not.toHaveBeenCalled();
    expect(api.adopted).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    await getMembershipBillingPortalUrl("buyer");
    expect(fallback).toHaveBeenCalledOnce();
  });

  // Web may deploy before the builder, whose older schema answers a cancel flow
  // with 400. The profile then shows the billing-unavailable notice.
  it("turns a builder refusal of the cancel flow into no URL", async () => {
    production();
    member({ status: "past_due" });
    api.portal.mockRejectedValue(new FixedMessageError("Membership payments are unavailable"));
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBeNull();
    production();
    member({ status: "past_due" }, adoptedFields);
    api.adopted.mockRejectedValue(new FixedMessageError("Membership payments are unavailable"));
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBeNull();
  });
});

it.each([
  ["past_due", true],
  ["active", false],
  ["trialing", false],
])("marks a %s plan's billing summary pastDue %s", async (status, pastDue) => {
  member({
    status,
    current_period_end: 1_900_000_000,
    latest_invoice: null,
    items: {
      data: [
        {
          quantity: 1,
          price: {
            id: "price_fixture",
            currency: "usd",
            unit_amount: 2500,
            billing_scheme: "per_unit",
            recurring: { interval: "month", interval_count: 1 },
          },
        },
      ],
    },
  });
  expect(await getMembershipBillingSummary("buyer")).toMatchObject({ pastDue });
});

describe("renewal cost", () => {
  const renewsAt = 1_800_000_000;
  const coupon = { duration: "forever", percent_off: 45, amount_off: null };
  it.each([
    ["no discount", null, 1, "$25.00"],
    ["a forever discount", { end: null, coupon }, 1, "$13.75"],
    [
      "a fixed discount across every seat",
      { end: null, coupon: { ...coupon, percent_off: null, amount_off: 999 } },
      2,
      "$40.01",
    ],
    ["a discount that outlasts the period", { end: renewsAt + 1, coupon }, 1, "$13.75"],
    ["a discount that ends at renewal", { end: renewsAt, coupon }, 1, "$25.00"],
    [
      "a first-payment discount",
      { end: null, coupon: { ...coupon, duration: "once" } },
      1,
      "$25.00",
    ],
  ])("shows the next charge with %s", async (_, discount, quantity, cost) => {
    member({
      status: "active",
      current_period_end: renewsAt,
      discount,
      items: {
        data: [
          {
            quantity,
            price: { unit_amount: 2500, currency: "usd", recurring: { interval: "month" } },
          },
        ],
      },
    });
    expect(await getMembershipBillingSummary("buyer")).toMatchObject({ cost });
  });
});

const summaryPlan = {
  status: "past_due",
  current_period_end: 1_900_000_000,
  latest_invoice: null,
  items: {
    data: [
      {
        quantity: 3,
        price: {
          id: "price_fixture",
          currency: "usd",
          unit_amount: 2500,
          billing_scheme: "per_unit",
          recurring: { interval: "year", interval_count: 1 },
        },
      },
    ],
  },
};
// Each row as its writer stores it: native checkouts through the store,
// adopted Rails teams through the handover store.
it.each([
  [
    "a signed-in team",
    { metadata: { bulk: "true", userId: "buyer" } },
    { ownerId: "buyer", membershipKind: "team", seats: 3 },
    true,
  ],
  [
    "a guest team",
    { metadata: { ...guestStamp, bulk: "true" } },
    { ownerId: "buyer", membershipKind: "team", seats: 3 },
    true,
  ],
  ["an adopted Rails team", {}, { ...adoptedFields, membershipKind: "team", seats: 3 }, true],
  [
    "an individual plan",
    { metadata: { bulk: "false", userId: "buyer" } },
    { ownerId: "buyer", membershipKind: "individual", seats: 1 },
    false,
  ],
])("marks %s's billing summary team %s", async (_, plan, fields, team) => {
  member({ ...summaryPlan, ...plan }, fields);
  expect(await getMembershipBillingSummary("buyer")).toMatchObject({ pastDue: true, team });
});

// The billing lookup still returns a released row: its customer stays this
// owner's. Rails bills it, so the page shows no notice and no buttons for it.
it.each([
  ["handed back to Rails", { ...adoptedFields.handover, state: "released", releasedAt: 2 }],
  ["with a handover record that doesn't decode", { state: "released" }],
])("gives a team %s no billing summary", async (_, handover) => {
  member(summaryPlan, { ...adoptedFields, handover, membershipKind: "team", seats: 3 });
  expect(await getMembershipBillingSummary("buyer")).toBeNull();
});
