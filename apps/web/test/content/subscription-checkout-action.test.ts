import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EGGHEAD_STRIPE_CATALOGUE } from "../../src/subscriptions/shadow/catalogue";
import { isEggheadSubscription } from "../../src/subscriptions/shadow/tenant";

const fixture = vi.hoisted(() => {
  let fields: Record<string, unknown> = {};
  const createSession = vi.fn(async () => ({
    id: "cs_test",
    url: "https://checkout.example.test",
    expires_at: 9000,
    livemode: false,
  }));
  const resolvePrice = vi.fn();
  const readProduct = vi.fn(async () => ({ metadata: { site: "egghead.io" } }));
  const current = vi.fn(async () => null);
  const imported = vi.fn(async () => false);
  const suppressed = vi.fn(async () => false);
  const services = vi.fn(() => ({
    configuration: { live: false, localPreview: false },
    adapter: { createMerchantCustomer: vi.fn() },
    payments: {
      stripe: {
        customers: {},
        products: { retrieve: readProduct },
        checkout: { sessions: { create: createSession } },
      },
    },
    db: { query: { merchantAccount: { findFirst: async () => ({ id: "merchant", status: 1 }) } } },
  }));
  const transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
    work({
      select: () => ({ from: () => ({ where: () => ({ for: async () => [{ fields }] }) }) }),
      update: () => ({
        set: (input: { fields: Record<string, unknown> }) => ({
          where: async () => {
            fields = input.fields;
          },
        }),
      }),
    }),
  );
  const activeProduct = vi.fn(async () => ({ prices: [{ id: "monthly" }, { id: "annual" }] }));
  return {
    createSession,
    readProduct,
    resolvePrice,
    current,
    imported,
    suppressed,
    services,
    transaction,
    activeProduct,
    reset: () => {
      fields = {};
    },
  };
});
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: () => ({ transaction: fixture.transaction }),
}));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({ transaction: fixture.transaction }),
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getMembershipServices: fixture.services,
  getActiveMembershipProduct: fixture.activeProduct,
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: fixture.current,
  hasImportedSubscriptionAccess: fixture.imported,
}));
vi.mock("../../src/access/erasure-suppression", () => ({
  runtimeSuppressionCheck: (purpose: string) => {
    expect(purpose).toBe("access");
    return fixture.suppressed;
  },
}));
vi.mock("../../src/subscriptions/personal-organization", () => ({
  ensurePersonalOrganization: async () => ({ organization: { id: "synthetic-org" } }),
}));
vi.mock("../../src/subscriptions/checkout-customer", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCheckoutCustomer: async () => "cus_test",
}));
vi.mock("@coursebuilder/commerce/resolve-checkout-price", () => ({
  resolveCheckoutPrice: fixture.resolvePrice,
}));
import { createMembershipCheckout } from "../../src/subscriptions/checkout";

beforeEach(() => {
  vi.clearAllMocks();
  fixture.reset();
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  vi.stubEnv("DATABASE_URL", "mysql://root:root@127.0.0.1:3307/coursebuilder_test");
  vi.stubEnv("STRIPE_SECRET_TOKEN", "sk_test_synthetic");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "synthetic-webhook");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-key");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3008");
  fixture.resolvePrice.mockResolvedValue({
    stripePrice: {
      id: "price_test",
      product: EGGHEAD_STRIPE_CATALOGUE.products[0],
      livemode: false,
      recurring: { interval: "month" },
    },
    merchantProduct: {
      id: "mapped",
      identifier: EGGHEAD_STRIPE_CATALOGUE.products[0],
      merchantAccountId: "merchant",
    },
  });
});
afterEach(() => vi.unstubAllEnvs());
const input = {
  user: { id: "synthetic-buyer", email: "buyer@example.test" },
  productId: "membership",
  priceId: "monthly",
  quantity: 1,
  requestOrigin: "http://localhost:3008",
  country: "US",
};

it.each([undefined, "", "0", "true"])(
  "server action refuses a disabled sales flag (%s) before reads or writes",
  async (flag) => {
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", flag);
    expect(await createMembershipCheckout(input)).toEqual({
      status: "refused",
      reason: "checkout-closed",
    });
    expect(fixture.current).not.toHaveBeenCalled();
    expect(fixture.suppressed).not.toHaveBeenCalled();
    expect(fixture.imported).not.toHaveBeenCalled();
    expect(fixture.services).not.toHaveBeenCalled();
    expect(fixture.transaction).not.toHaveBeenCalled();
    expect(fixture.createSession).not.toHaveBeenCalled();
  },
);
it.each(["STRIPE_WEBHOOK_SECRET", "EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"])(
  "keeps payment closed without %s even when local preview can display prices",
  async (key) => {
    vi.stubEnv(key, undefined);
    vi.stubEnv("EGGHEAD_LOCAL_MEMBERSHIP", "true");
    expect(await createMembershipCheckout(input)).toEqual({
      status: "refused",
      reason: "checkout-closed",
    });
    expect(fixture.createSession).not.toHaveBeenCalled();
    expect(fixture.transaction).not.toHaveBeenCalled();
  },
);
it("does not charge someone already covered by an imported membership", async () => {
  fixture.imported.mockResolvedValueOnce(true);
  expect(await createMembershipCheckout(input)).toEqual({
    status: "refused",
    reason: "already-covered",
  });
  expect(fixture.imported).toHaveBeenCalledWith(input.user.id);
  expect(fixture.services).not.toHaveBeenCalled();
  expect(fixture.transaction).not.toHaveBeenCalled();
  expect(fixture.createSession).not.toHaveBeenCalled();
});
it("holds a suppressed identity for support before any checkout writes", async () => {
  fixture.suppressed.mockResolvedValueOnce(true);
  expect(await createMembershipCheckout(input)).toEqual({
    status: "refused",
    reason: "contact-support",
  });
  expect(fixture.suppressed).toHaveBeenCalledWith(input.user.email);
  expect(fixture.services).not.toHaveBeenCalled();
  expect(fixture.transaction).not.toHaveBeenCalled();
  expect(fixture.createSession).not.toHaveBeenCalled();
});
it("the synthetic catalogue object needs items, not a customer field", () => {
  expect(
    isEggheadSubscription(
      {
        items: {
          data: [{ price: { id: "price_test", product: EGGHEAD_STRIPE_CATALOGUE.products[0] } }],
        },
      },
      {},
    ),
  ).toBe(true);
});
it.each(["monthly", "annual"])(
  "server action accepts a catalogue match and sends the selected %s price",
  async (priceId) => {
    expect(await createMembershipCheckout({ ...input, priceId })).toEqual({
      status: "ready",
      url: "https://checkout.example.test",
    });
    expect(fixture.resolvePrice).toHaveBeenCalledWith(expect.objectContaining({ priceId }));
    expect(fixture.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "subscription",
        payment_method_types: ["card"],
        line_items: [{ price: "price_test", quantity: 1 }],
      }),
      expect.any(Object),
    );
  },
);
it("the named local-preview test catalogue can start a test-mode checkout", async () => {
  const services = fixture.services();
  fixture.services.mockReturnValueOnce({
    ...services,
    configuration: { live: false, localPreview: true },
  });
  fixture.resolvePrice.mockResolvedValue({
    stripePrice: {
      id: "price_local_test",
      product: "prod_local_test",
      livemode: false,
      recurring: { interval: "month" },
    },
    merchantProduct: {
      id: "local-mapping",
      identifier: "prod_local_test",
      merchantAccountId: "merchant",
    },
  });
  expect(await createMembershipCheckout({ ...input, quantity: 5 })).toEqual({
    status: "ready",
    url: "https://checkout.example.test",
  });
  expect(fixture.createSession).toHaveBeenCalledWith(
    expect.objectContaining({ line_items: [{ price: "price_local_test", quantity: 5 }] }),
    expect.any(Object),
  );
});

it("local preview refuses a Stripe price whose own product differs from the merchant mapping", async () => {
  const services = fixture.services();
  fixture.services.mockReturnValueOnce({
    ...services,
    configuration: { live: false, localPreview: true },
  });
  fixture.resolvePrice.mockResolvedValue({
    stripePrice: { id: "price_bad", product: "prod_foreign", livemode: false, recurring: {} },
    merchantProduct: { identifier: "prod_local_test", merchantAccountId: "merchant" },
  });
  await expect(createMembershipCheckout(input)).rejects.toThrow("does not match");
  expect(fixture.createSession).not.toHaveBeenCalled();
});

it("checks the site of a mapped product before taking payment", async () => {
  fixture.readProduct.mockResolvedValueOnce({ metadata: { site: "another-property" } });
  await expect(createMembershipCheckout(input)).rejects.toThrow("outside the egghead site");
  expect(fixture.createSession).not.toHaveBeenCalled();
});

it("server action rejects a foreign catalogue mapping before creating a paid session", async () => {
  fixture.resolvePrice.mockResolvedValue({
    stripePrice: { id: "price_other", product: "prod_other", livemode: false, recurring: {} },
    merchantProduct: { identifier: "prod_other", merchantAccountId: "merchant" },
  });
  await expect(createMembershipCheckout(input)).rejects.toThrow("outside the egghead catalogue");
  expect(fixture.createSession).not.toHaveBeenCalled();
});
