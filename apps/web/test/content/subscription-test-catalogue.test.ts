import { afterEach, expect, it, vi } from "vitest";
import type { TenantCatalogue } from "../../src/subscriptions/shadow/tenant";
import { assertEggheadSubscriptionTenant } from "../../src/subscriptions/tenant";

const fixture = vi.hoisted(() => ({
  product: "prod_local_test",
  mapping: vi.fn(async () => ({ identifier: "prod_local_test" })),
}));
vi.mock("../../src/local-membership/catalog", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getLocalMembershipServices: () => ({
    adapter: { getMerchantProductForProductId: fixture.mapping },
  }),
}));
vi.mock("../../src/coursebuilder/stripe-provider", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  retrieveEggheadStripeSubscription: async (
    _provider: unknown,
    id: string,
    catalogue?: TenantCatalogue,
  ) => {
    const raw = {
      id,
      customer: "cus_local_test",
      items: { data: [{ price: { id: "price_local_test", product: fixture.product } }] },
    };
    await assertEggheadSubscriptionTenant(
      raw,
      async () => ({ metadata: { site: "egghead.io" } }),
      catalogue,
    );
    return raw;
  },
}));
import { getStripeProvider } from "../../src/coursebuilder/stripe-provider";
import { isLocalMembershipEnabled } from "../../src/local-membership/catalog";
import { loadTenantStripeSubscription } from "../../src/subscriptions/stripe-billing";
afterEach(() => {
  vi.unstubAllEnvs();
  fixture.product = "prod_local_test";
});
it.each([
  ["beta", "development"],
  ["production", "development"],
  ["local", "production"],
])("local preview is disabled for runtime %s / node %s", (runtime, node) => {
  vi.stubEnv("EGGHEAD_LOCAL_MEMBERSHIP", "true");
  vi.stubEnv("EGGHEAD_RUNTIME", runtime);
  vi.stubEnv("NODE_ENV", node);
  expect(isLocalMembershipEnabled()).toBe(false);
});

it("the named local-preview test catalogue accepts only the existing test merchant mapping", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("EGGHEAD_LOCAL_MEMBERSHIP", "true");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "sk_test_synthetic");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "synthetic");
  const provider = getStripeProvider();
  if (!provider) throw new Error("Fixture provider is missing");
  await expect(loadTenantStripeSubscription(provider, "sub_local_test")).resolves.toMatchObject({
    id: "sub_local_test",
  });
  expect(fixture.mapping).toHaveBeenCalledWith("local-multiple-price-membership");
  fixture.product = "prod_other_test";
  await expect(loadTenantStripeSubscription(provider, "sub_other_test")).rejects.toMatchObject({
    code: "not-egghead",
  });
});
