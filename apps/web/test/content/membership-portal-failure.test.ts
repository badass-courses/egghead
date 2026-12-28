import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { afterEach, expect, it, vi } from "vitest";
import { getMembershipBillingPortalUrl } from "../../src/subscriptions/billing";

const api = vi.hoisted(() => ({ provider: vi.fn(), portal: vi.fn() }));
vi.mock("../../src/subscriptions/status", () => ({
  getBillingSubscriptionForUser: async () => ({ merchantSubscriptionId: "local-plan" }),
}));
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
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getMembershipStripeProvider: api.provider,
  getSiteUrl: () => "https://egghead-web.vercel.app",
}));
vi.mock("../../src/subscriptions/pilot", () => ({ membershipPortal: api.portal }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
it("returns the profile fallback when the member's portal is temporarily unavailable", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "1");
  const adapter = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  Object.assign(adapter, {
    getSubscription: async () => ({
      id: "sub_fixture",
      customer: "cus_fixture",
      status: "active",
    }),
  });
  api.provider.mockReturnValue({ options: { paymentsAdapter: adapter } });
  api.portal.mockRejectedValueOnce(new Error("synthetic provider rejection"));
  await expect(getMembershipBillingPortalUrl("buyer")).resolves.toBeNull();
  expect(api.portal).toHaveBeenCalledWith(
    adapter.stripe,
    "cus_fixture",
    "sub_fixture",
    "buyer",
    undefined,
    expect.any(Function),
  );
});
