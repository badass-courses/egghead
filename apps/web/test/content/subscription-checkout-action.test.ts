import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { isEggheadSubscription } from "@egghead/core/egghead-tenant";
import { suppressionHmac } from "@egghead/core/erasure-suppression";
import { checkoutSupportReference } from "../../src/subscriptions/alerts";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";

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
  const readSession = vi.fn();
  // The buyer's row in the signup intent table, for the held-payment check.
  const intent = vi.fn<(sql: string, values: unknown[]) => Promise<unknown[]>>(async () => []);
  const services = vi.fn(() => ({
    configuration: { live: false, localPreview: false },
    adapter: { createMerchantCustomer: vi.fn() },
    payments: {
      stripe: {
        customers: {},
        products: { retrieve: readProduct },
        checkout: { sessions: { create: createSession, retrieve: readSession } },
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
    readSession,
    intent,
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
const discountRows = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock("../../src/subscriptions/discount-catalog", () => ({
  loadDiscounts: async () => discountRows.current,
}));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: () => ({ transaction: fixture.transaction }),
  getMembershipSqlClient: () => ({
    query: async (sql: string, values: unknown[]) => [await fixture.intent(sql, values), []],
  }),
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
  hasLibraryAccess: fixture.imported,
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
const intentKey = () => suppressionHmac("buyer@example.test", "synthetic-key");
const checkFailed = new Error("Native signup payment check failed");
const line = (kind: string, detail: object) =>
  `[egghead-subscriptions] ${kind} ${JSON.stringify(detail)}`;
const nothingSold = () => {
  expect(fixture.transaction).not.toHaveBeenCalled();
  expect(fixture.createSession).not.toHaveBeenCalled();
};
it.each(["parked", "paid_pending", "pay_parked"])(
  "sends a buyer whose earlier order is %s to Support instead of selling again",
  async (state) => {
    fixture.intent.mockResolvedValueOnce([{ state, sessionId: "cs_earlier" }]);
    const user = { ...input.user, email: "Buyer@Example.test" };
    expect(await createMembershipCheckout({ ...input, user })).toEqual({
      status: "refused",
      reason: "contact-support",
    });
    // The record is found by the member's own address, however it's typed.
    expect(fixture.intent.mock.calls).toEqual([
      [
        "SELECT state, sessionId FROM egghead_NativeSignupIntent WHERE identityHmac = ? LIMIT 1",
        [await intentKey()],
      ],
    ]);
    expect(fixture.readSession).not.toHaveBeenCalled();
    nothingSold();
  },
);
it.each(["session_open", "pay_open"])(
  "asks Stripe about an earlier %s order before selling",
  async (state) => {
    const earlier = { id: "cs_earlier", livemode: false };
    const read = (session: object) => {
      fixture.intent.mockResolvedValueOnce([{ state, sessionId: "cs_earlier" }]);
      fixture.readSession.mockResolvedValueOnce(session);
      return createMembershipCheckout(input);
    };
    await mapInOrder(["paid", "no_payment_required"], async (payment_status) =>
      expect(await read({ ...earlier, status: "complete", payment_status })).toEqual({
        status: "refused",
        reason: "contact-support",
      }),
    );
    // A buyer is waiting, so the read is short.
    expect(fixture.readSession.mock.calls[0]).toEqual([
      "cs_earlier",
      {},
      { timeout: 5000, maxNetworkRetries: 1 },
    ]);
    nothingSold();
    // Anything we can't trust or read is not "hasn't paid", and isn't "has paid".
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnings.mockClear();
    const reference = checkoutSupportReference("cs_earlier");
    const missing = line("alert=earlier-payment-missing", { reference });
    const unpaid = (status: string | null, payment: string) =>
      line("alert=earlier-payment-unpaid", { reference, status, payment });
    await mapInOrder(
      [
        [{ id: "cs_other", status: "open" }, missing],
        [{ livemode: true, status: "open" }, missing],
        [{ status: "complete", payment_status: "unpaid" }, unpaid("complete", "unpaid")],
        [{ status: null, payment_status: "paid" }, unpaid(null, "paid")],
      ] as const,
      async ([session, alert]) => {
        errors.mockClear();
        await expect(read({ ...earlier, ...session })).rejects.toThrow(checkFailed);
        expect(errors.mock.calls).toEqual([[alert]]);
      },
    );
    const failing = async (error: Error) => {
      errors.mockClear();
      fixture.intent.mockResolvedValueOnce([{ state, sessionId: "cs_earlier" }]);
      fixture.readSession.mockRejectedValueOnce(error);
      await expect(createMembershipCheckout(input)).rejects.toThrow(checkFailed);
    };
    const type = "StripeInvalidRequestError";
    await failing(
      Object.assign(new Error("No such session: cs_earlier"), { type, code: "resource_missing" }),
    );
    // Trying again can't help this buyer, so it's an alert.
    expect(errors.mock.calls).toEqual([[missing]]);
    expect(warnings).not.toHaveBeenCalled();
    await failing(Object.assign(new Error("timed out on cs_earlier"), { type: "StripeAPIError" }));
    expect(errors).not.toHaveBeenCalled();
    const detail = {
      source: "stripe",
      reference,
      name: "Error",
      type: "StripeAPIError",
      code: null,
    };
    expect(warnings.mock.calls).toEqual([[line("warning=earlier-payment-unreadable", detail)]]);
    // A busy Stripe passes. A key that's wrong or lacks a permission doesn't.
    await mapInOrder(
      [
        ["StripeRateLimitError", "warning"],
        ["StripeConnectionError", "warning"],
        ["StripeAuthenticationError", "alert"],
        ["StripePermissionError", "alert"],
      ] as const,
      async ([fault, kind]) => {
        warnings.mockClear();
        await failing(Object.assign(new Error("no answer for cs_earlier"), { type: fault }));
        const said = line(`${kind}=earlier-payment-unreadable`, { ...detail, type: fault });
        expect([warnings.mock.calls, errors.mock.calls]).toEqual(
          kind === "alert" ? [[], [[said]]] : [[[said]], []],
        );
      },
    );
    nothingSold();
    // Never paid: they can buy.
    await mapInOrder(["open", "expired"], async (status) =>
      expect(await read({ ...earlier, status })).toMatchObject({ status: "ready" }),
    );
  },
);
it.each([0, 1, 2, 3])(
  "sells nothing when the earlier order is delivered after %i of the reads",
  async (after) => {
    let reads = 0;
    const delivered = () => reads++ >= after;
    fixture.intent.mockImplementationOnce(async () => [
      { state: delivered() ? "pay_fulfilled" : "pay_open", sessionId: "cs_earlier" },
    ]);
    fixture.readSession.mockResolvedValueOnce({
      id: "cs_earlier",
      livemode: false,
      status: "complete",
      payment_status: "paid",
    });
    // The delivery gives access as it closes the order.
    fixture.current.mockImplementationOnce(async () => {
      reads++;
      return null;
    });
    fixture.imported.mockImplementationOnce(async () => delivered());
    expect(await createMembershipCheckout(input)).toEqual({
      status: "refused",
      reason: after === 0 ? "already-covered" : "contact-support",
    });
    nothingSold();
    // A refusal leaves the later answers unused.
    for (const read of [fixture.readSession, fixture.current, fixture.imported]) read.mockReset();
  },
);
it.each(["opening", "pay_opening"])(
  "an earlier order that is still %s hasn't reached Stripe's page, so it doesn't stop a sale",
  async (state) => {
    fixture.intent.mockResolvedValueOnce([{ state, sessionId: null }]);
    expect(await createMembershipCheckout(input)).toMatchObject({ status: "ready" });
    expect(fixture.readSession).not.toHaveBeenCalled();
  },
);
it("sells nothing while the earlier order can't be read", async () => {
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const lost = Object.assign(new Error("lost buyer@example.test"), { code: "ECONNRESET" });
  fixture.intent.mockRejectedValueOnce(lost);
  await expect(createMembershipCheckout(input)).rejects.toThrow(checkFailed);
  expect(warnings.mock.calls).toEqual([
    [
      '[egghead-subscriptions] warning=earlier-payment-unreadable {"source":"database","name":"Error","type":null,"code":"ECONNRESET"}',
    ],
  ]);
  nothingSold();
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

it("a preview checkout asks Stripe for the expiry its new reservation pinned", async () => {
  const { CHECKOUT_SESSION_SECONDS } = await import("@egghead/core/checkout-session");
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
  const before = Math.floor(Date.now() / 1000);
  expect(await createMembershipCheckout(input)).toMatchObject({ status: "ready" });
  const after = Math.floor(Date.now() / 1000);
  const calls: unknown[][] = fixture.createSession.mock.calls;
  const asked = z.object({ expires_at: z.number() }).parse(calls.at(-1)?.[0]).expires_at;
  expect(asked).toBeGreaterThanOrEqual(before + CHECKOUT_SESSION_SECONDS);
  expect(asked).toBeLessThanOrEqual(after + CHECKOUT_SESSION_SECONDS);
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

it("recomputes a regional quote before reserving and pins the original card session on retry", async () => {
  const { displayDiscount } = await import("../../src/subscriptions/discount-pricing");
  const { PRO_BANDS, proSeatCents } = await import("@egghead/core/membership-offer");
  const row = {
    selection: "ppp",
    interval: "monthly",
    amount: { percentOff: 45 },
    coupon: "regional",
    duration: { kind: "forever" },
    expiresAt: null,
  };
  discountRows.current = [row];
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  const display = displayDiscount({ ppp: "1" }, "monthly", "SK", discountRows.current);
  if (!display || display === "unavailable") throw new Error("Missing regional offer");
  const order = {
    ...input,
    country: "SK",
    offer: "individual",
    productId: "egghead-pro",
    priceId: "egghead-pro-monthly",
    discount: { selection: display.selection, key: display.key },
    quotedCents: String(display.total),
  };
  const merchant = {
    identifier: "prod_local",
    id: "merchant-product",
    status: 1,
    merchantAccountId: "merchant",
    productId: order.productId,
  };
  const price = {
    id: "price_local",
    product: merchant.identifier,
    active: true,
    livemode: false,
    type: "recurring",
    currency: "usd",
    unit_amount: null,
    transform_quantity: null,
    billing_scheme: "tiered",
    tiers_mode: "volume",
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
    tiers: PRO_BANDS.map((up_to) => ({
      up_to,
      unit_amount: proSeatCents("monthly", up_to ?? 100),
    })),
  };
  const local = {
    id: order.priceId,
    productId: order.productId,
    status: 1,
    unitAmount: 25,
    fields: {
      offer: { offered: true },
      stripe: {
        active: true,
        supported: false,
        type: "recurring",
        currency: "usd",
        livemode: false,
        unitAmountMinor: null,
        recurring: { interval: "month", intervalCount: 1 },
        identifier: price.id,
        productIdentifier: merchant.identifier,
      },
    },
  };
  const services = fixture.services();
  const coupon = vi.fn(async () => ({
    id: row.coupon,
    valid: true,
    livemode: false,
    redeem_by: null,
    amount_off: null,
    percent_off: 45,
    currency: null,
    duration: "forever",
    duration_in_months: null,
  }));
  const open = vi.fn(
    async (params: { metadata: Record<string, string> }, _options: { idempotencyKey: string }) => ({
      id: "cs_test",
      url: "https://checkout.example.test",
      expires_at: 4102444800,
      livemode: false,
      created: 1000,
      amount_subtotal: 2500,
      amount_total: 1375,
      currency: "usd",
      payment_method_types: ["card"],
      metadata: params.metadata,
      total_details: { amount_discount: 1125, amount_tax: 0 },
    }),
  );
  Object.assign(services.configuration, { localPreview: true, productId: order.productId });
  Object.assign(services.adapter, {
    getMerchantProductForProductId: async () => merchant,
    getMerchantPriceForPriceId: async () => ({
      identifier: price.id,
      merchantAccountId: "merchant",
      merchantProductId: merchant.id,
      priceId: order.priceId,
      status: 1,
    }),
  });
  Object.assign(services.payments.stripe, {
    prices: { retrieve: async () => price },
    coupons: { retrieve: coupon },
    products: {
      retrieve: async () => ({
        id: merchant.identifier,
        metadata: { site: "egghead.io" },
        active: true,
        livemode: false,
      }),
    },
    checkout: { sessions: { create: open } },
  });
  for (let i = 0; i < 4; i++) {
    fixture.services.mockReturnValueOnce(services);
    fixture.activeProduct.mockResolvedValueOnce({ prices: [local] });
  }
  await expect(createMembershipCheckout({ ...order, quotedCents: "1" })).rejects.toThrow();
  await expect(createMembershipCheckout({ ...order, country: "US" })).rejects.toThrow();
  expect(fixture.transaction).not.toHaveBeenCalled();
  expect(coupon).not.toHaveBeenCalled();
  await expect(createMembershipCheckout(order)).resolves.toMatchObject({ status: "ready" });
  await expect(createMembershipCheckout(order)).resolves.toMatchObject({ status: "ready" });
  expect(open.mock.calls[0]).toEqual(open.mock.calls[1]);
  expect(open.mock.calls[0]?.[0]).toMatchObject({
    payment_method_types: ["card"],
    discounts: [{ coupon: row.coupon }],
    line_items: [{ price: price.id, quantity: 1 }],
    metadata: {
      country: "SK",
      priceId: order.priceId,
      egghead_discount: expect.stringContaining("1375"),
    },
  });
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "0");
  await expect(createMembershipCheckout(order)).resolves.toMatchObject({ status: "refused" });
  expect(open).toHaveBeenCalledTimes(2);
});
