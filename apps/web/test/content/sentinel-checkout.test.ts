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
it("workshop checkout refuses the reserved user before offer, payment or database operations", async () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  deps.user.mockResolvedValue({ id: "erased", email: "erased@users.invalid" });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(startWorkshopCheckout(new FormData())).rejects.toBeInstanceOf(
    ErasureSentinelRefusal,
  );
  expect(deps.workshop).not.toHaveBeenCalled();
  expect(deps.offer).not.toHaveBeenCalled();
  expect(deps.payments).not.toHaveBeenCalled();
  expect(deps.price).not.toHaveBeenCalled();
  expect(deps.database).not.toHaveBeenCalled();
  expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
    event: "support_fault",
    customerRef: null,
    retryable: false,
  });
});
