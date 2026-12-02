import { beforeEach, describe, expect, it, vi } from "vitest";
const data = vi.hoisted(() => {
  const state = { quantity: 1 };
  class SyntheticAdapter {
    async getSubscription() {
      return {
        id: "sub_synthetic",
        customer: "cus_synthetic",
        status: "active",
        current_period_end: 2_000_000_000,
        cancel_at_period_end: false,
        latest_invoice: null,
        items: {
          data: [
            {
              quantity: state.quantity,
              price: {
                unit_amount: 1000,
                currency: "usd",
                recurring: { interval: "month", interval_count: 1 },
              },
            },
          ],
        },
      };
    }
  }
  return { state, SyntheticAdapter };
});
vi.mock("@coursebuilder/commerce/stripe-provider", () => ({
  StripePaymentAdapter: data.SyntheticAdapter,
}));
vi.mock("../status", () => ({
  getBillingSubscriptionForUser: async () => ({ merchantSubscriptionId: "ms_synthetic" }),
}));
vi.mock("../../db/adapter", () => ({
  getEggheadDatabase: () => ({
    query: {
      merchantSubscription: {
        findFirst: async () => ({
          identifier: "sub_synthetic",
          merchantCustomerId: "mc_synthetic",
        }),
      },
      merchantCustomer: { findFirst: async () => ({ id: "mc_synthetic" }) },
    },
  }),
}));
vi.mock("../../coursebuilder/stripe-provider", () => ({
  getStripeProvider: () => ({ options: { paymentsAdapter: new data.SyntheticAdapter() } }),
  getSiteUrl: () => "https://synthetic.invalid",
  retrieveStripeEventCreatedAt: async () => 1,
}));
import { getMembershipBillingSummary } from "../billing";
import { normalizeStripeBillingSnapshot } from "../stripe-billing";

beforeEach(() => {
  data.state.quantity = 1;
});
describe("non-grant shared helper callers retain their contract", () => {
  it("production membership billing summary remains absent for zero quantity", async () => {
    expect(await getMembershipBillingSummary("user_synthetic")).not.toBeNull();
    data.state.quantity = 0;
    expect(await getMembershipBillingSummary("user_synthetic")).toBeNull();
  });
  it("native billing normalizer still rejects zero quantity before lifecycle access", async () => {
    data.state.quantity = 0;
    const raw = await new data.SyntheticAdapter().getSubscription();
    expect(() =>
      normalizeStripeBillingSnapshot(raw, {
        id: "evt_synthetic",
        createdAt: 1,
        observedAt: 2,
        kind: "subscription_update",
      }),
    ).toThrow("single-item subscription");
  });
});
