import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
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
    const { adapter } = member();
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
    );
    expect(api.adopted).not.toHaveBeenCalled();
  });

  it.each([undefined, "cancel" as const])(
    "sends an adopted team's owner to the adopted portal (flow %s)",
    async (flow) => {
      production();
      member({}, adoptedFields);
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

  it("keeps a released team on the regular path, which refuses an untagged customer", async () => {
    production();
    member(
      {},
      {
        ...adoptedFields,
        handover: { ...adoptedFields.handover, state: "released", releasedAt: 2 },
      },
    );
    api.portal.mockResolvedValue(null);
    await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBeNull();
    expect(api.adopted).not.toHaveBeenCalled();
    expect(api.portal).toHaveBeenCalledOnce();
  });

  it.each([
    ["a scheduled cancel", { cancel_at_period_end: true }],
    ["a canceled plan", { status: "canceled" }],
  ])("offers no cancel flow for %s", async (_, plan) => {
    production();
    member(plan);
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBeNull();
    expect(api.portal).not.toHaveBeenCalled();
  });

  it("opens the cancel deep link directly outside the production writer", async () => {
    const { adapter, fallback } = member();
    api.direct.mockResolvedValue("https://billing.stripe.com/p/session/test-cancel");
    await expect(getMembershipBillingPortalUrl("buyer", "cancel")).resolves.toBe(
      "https://billing.stripe.com/p/session/test-cancel",
    );
    expect(api.direct).toHaveBeenCalledWith(
      adapter.stripe,
      { customerId: "cus_fixture", subscriptionId: "sub_fixture", flow: "cancel" },
      undefined,
      "https://egghead-web.vercel.app/profile",
    );
    expect(fallback).not.toHaveBeenCalled();
    await getMembershipBillingPortalUrl("buyer");
    expect(fallback).toHaveBeenCalledOnce();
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
