import { afterEach, expect, it, vi } from "vitest";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
const deps = vi.hoisted(() => ({
  user: vi.fn(),
  database: vi.fn(),
  services: vi.fn(),
  organization: vi.fn(),
  subscription: vi.fn(),
  workshop: vi.fn(),
  offer: vi.fn(),
  payments: vi.fn(),
  price: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: deps.database,
  getCourseBuilderAdapter: deps.database,
}));
vi.mock("../../src/db/local-docker", () => ({
  assertCommerceWritesAllowed: () => {},
  getEggheadRuntime: () => "local",
}));
vi.mock("../../src/subscriptions/write-policy", () => ({
  assertMembershipWritesAllowed: () => {},
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getMembershipServices: deps.services,
  getActiveMembershipProduct: vi.fn(),
}));
vi.mock("../../src/subscriptions/personal-organization", () => ({
  ensurePersonalOrganization: deps.organization,
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: deps.subscription,
}));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: deps.user }));
vi.mock("../../src/workshops/catalog", () => ({
  getPublishedWorkshop: deps.workshop,
  getWorkshopOffer: deps.offer,
}));
vi.mock("../../src/workshops/payments", () => ({
  getWorkshopPayments: deps.payments,
  workshopCheckoutOrigin: vi.fn(),
}));
vi.mock("@coursebuilder/commerce/resolve-checkout-price", () => ({
  resolveCheckoutPrice: deps.price,
}));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "https://synthetic.invalid",
  expireStripeSubscriptionCheckoutSession: vi.fn(),
}));
import { createMembershipCheckout } from "../../src/subscriptions/checkout";
import { startWorkshopCheckout } from "../../src/workshops/checkout";
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
it("membership checkout refuses the reserved user before organization, provider or database writes", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(
    createMembershipCheckout({
      user: { id: "erased", email: "erased@users.invalid" },
      productId: "synthetic",
      priceId: "synthetic",
      quantity: 1,
      requestOrigin: null,
      country: "US",
    }),
  ).rejects.toBeInstanceOf(ErasureSentinelRefusal);
  expect(deps.organization).not.toHaveBeenCalled();
  expect(deps.subscription).not.toHaveBeenCalled();
  expect(deps.database).not.toHaveBeenCalled();
  expect(deps.services).not.toHaveBeenCalled();
  expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
    event: "support_fault",
    customerRef: null,
    retryable: false,
  });
});
it("workshop validates input before any identity lookup, preserving original failure order", async () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  await expect(startWorkshopCheckout(new FormData())).rejects.toThrow();
  expect(deps.user).not.toHaveBeenCalled();
  expect(deps.workshop).not.toHaveBeenCalled();
});
it("valid workshop checkout refuses the reserved user before creating a provider session", async () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  deps.user.mockResolvedValue({ id: "erased", email: "erased@users.invalid" });
  deps.workshop.mockResolvedValue({
    id: "synthetic",
    fields: {
      state: "published",
      startsAt: new Date(Date.now() + 86400000).toISOString(),
      title: "Synthetic",
    },
  });
  deps.offer.mockResolvedValue({ productId: "synthetic", priceId: "synthetic" });
  const create = vi.fn();
  deps.payments.mockReturnValue({
    live: false,
    payments: { stripe: { checkout: { sessions: { create } } } },
  });
  deps.price.mockResolvedValue({
    stripePrice: { id: "price_synthetic", recurring: null, livemode: false, unit_amount: 100 },
  });
  const data = new FormData();
  data.set("workshopId", "synthetic");
  data.set("requestId", "00000000-0000-4000-8000-000000000001");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(startWorkshopCheckout(data)).rejects.toBeInstanceOf(ErasureSentinelRefusal);
  expect(deps.workshop).toHaveBeenCalledOnce();
  expect(deps.price).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
    event: "support_fault",
    customerRef: null,
    retryable: false,
  });
});
