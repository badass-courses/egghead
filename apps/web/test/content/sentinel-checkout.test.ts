import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ErasureSentinelRefusal } from "@egghead/core/erasure-sentinel";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
const deps = vi.hoisted(() => ({
  origin: vi.fn(),
  checkoutOrigin: vi.fn(() => "https://synthetic.invalid"),
  user: vi.fn(),
  database: vi.fn(),
  services: vi.fn(),
  organization: vi.fn(),
  subscription: vi.fn(),
  workshop: vi.fn(),
  offer: vi.fn(),
  payments: vi.fn(),
  price: vi.fn(),
  product: vi.fn(),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ origin: deps.origin() ?? "http://localhost:3000" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string): never => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  },
}));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: deps.database,
  getMembershipSqlClient: () => ({ query: async () => [[], []] }),
  getCourseBuilderAdapter: deps.database,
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
  getActiveMembershipProduct: deps.product,
}));
vi.mock("../../src/subscriptions/personal-organization", () => ({
  ensurePersonalOrganization: deps.organization,
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: deps.subscription,
  hasLibraryAccess: async () => false,
}));
vi.mock("../../src/access/erasure-suppression", () => ({
  runtimeSuppressionCheck: () => async () => false,
}));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: deps.user }));
vi.mock("../../src/workshops/catalog", () => ({
  getPublishedWorkshop: deps.workshop,
  getWorkshopOffer: deps.offer,
}));
vi.mock("../../src/workshops/payments", () => ({
  getWorkshopPayments: deps.payments,
  workshopCheckoutOrigin: deps.checkoutOrigin,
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
import { startSubscriptionCheckout } from "../../src/app/pricing/actions";
import CheckoutSupportPage from "../../src/app/checkout/support/page";
import {
  CHECKOUT_RESERVATION_FIELD,
  readCheckoutReservation,
} from "../../src/subscriptions/checkout-reservation";
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "synthetic-webhook");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-key");
  deps.checkoutOrigin.mockReturnValue("https://synthetic.invalid");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
function workshopFixture(
  kind:
    | "sentinel"
    | "returned"
    | "fresh"
    | "live"
    | "guest"
    | "imported"
    | "mismatch"
    | "foreign"
    | "deleted"
    | "retrieve-error",
) {
  const actor = { id: "new_person", email: "person@example.test" };
  const customer = {
    id: "cus_synthetic",
    email: actor.email,
    livemode: false,
    metadata: {
      userId:
        kind === "returned" ? "erased" : kind === "imported" ? "legacy_rails_actor" : actor.id,
      egghead_owner: kind === "imported" ? "rails" : "cb",
      egghead_owner_timeline: kind === "imported" ? "rails@0" : "cb@0",
    },
  };
  const mapping = {
    id: "mc_synthetic",
    userId: kind === "mismatch" ? "other_person" : actor.id,
    identifier: customer.id,
    merchantAccountId: kind === "foreign" ? "ma_legacy" : "ma_synthetic",
    status: 1,
    createdAt: null,
  };
  const create = vi.fn(async (_input: unknown) => customer),
    retrieve = vi.fn(async (_id: string) => {
      if (kind === "retrieve-error") throw new Error("private Stripe transport failure");
      return kind === "deleted" ? { id: customer.id, deleted: true as const } : customer;
    }),
    update = vi.fn();
  const save = vi.fn(async () => mapping);
  const ownMapping = vi.fn(async () =>
    [
      "sentinel",
      "live",
      "returned",
      "imported",
      "mismatch",
      "foreign",
      "deleted",
      "retrieve-error",
    ].includes(kind)
      ? mapping
      : null,
  );
  const lookup = vi.fn(async () =>
    kind === "sentinel" ? { userId: "erased" } : { userId: actor.id },
  );
  const session = vi.fn(async (_input: unknown, _options: { idempotencyKey: string }) => ({
    url: "https://checkout.synthetic.invalid/session",
    livemode: false,
  }));
  deps.database.mockReturnValue({
    getMerchantCustomerForUserId: ownMapping,
    createMerchantCustomer: save,
    query: { merchantCustomer: { findFirst: lookup } },
  });
  deps.user.mockResolvedValue(kind === "guest" ? null : actor);
  deps.workshop.mockResolvedValue({
    id: "synthetic",
    fields: {
      state: "published",
      startsAt: new Date(Date.now() + 86400000).toISOString(),
      title: "Synthetic",
    },
  });
  deps.offer.mockResolvedValue({ productId: "synthetic", priceId: "synthetic" });
  deps.payments.mockReturnValue({
    live: false,
    payments: {
      stripe: {
        customers: { create, retrieve, update },
        checkout: { sessions: { create: session } },
      },
    },
  });
  deps.price.mockResolvedValue({
    stripePrice: { id: "price_synthetic", recurring: null, livemode: false, unit_amount: 100 },
    merchantProduct: { merchantAccountId: "ma_synthetic" },
  });
  const form = new FormData();
  form.set("workshopId", "synthetic");
  form.set("requestId", "00000000-0000-4000-8000-000000000001");
  return { form, create, retrieve, update, save, lookup, ownMapping, session };
}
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
  await expect(startWorkshopCheckout(data)).rejects.toThrow("NEXT_REDIRECT:/checkout/support");
  expect(deps.workshop).toHaveBeenCalledOnce();
  expect(deps.price).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
    event: "support_fault",
    customerRef: null,
    retryable: false,
  });
});
it("membership server action redirects a sentinel refusal to the support page", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  deps.user.mockResolvedValue({ id: "erased", email: "erased@users.invalid" });
  const form = new FormData();
  form.set("productId", "synthetic");
  form.set("priceId", "synthetic");
  form.set("quantity", "1");
  await expect(startSubscriptionCheckout(form)).rejects.toThrow("NEXT_REDIRECT:/checkout/support");
  expect(deps.services).not.toHaveBeenCalled();
});
it("support page is plain human copy with no internal error or identity details", () => {
  vi.stubGlobal("React", React);
  const html = renderToStaticMarkup(React.createElement(CheckoutSupportPage));
  expect(html).toContain("Contact support");
  expect(html).toContain("mailto:support@egghead.io");
  expect(html).not.toMatch(/erasure_|support_fault|customerRef|userId|cus_/);
});
it("workshop refuses a sentinel Stripe-id mapping before any provider call, even without an HMAC key", async () => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = workshopFixture("sentinel");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow("NEXT_REDIRECT:/checkout/support");
  expect(f.lookup).toHaveBeenCalledOnce();
  expect(f.retrieve).not.toHaveBeenCalled();
  expect(f.create).not.toHaveBeenCalled();
  expect(f.update).not.toHaveBeenCalled();
  expect(f.save).not.toHaveBeenCalled();
  expect(f.session).not.toHaveBeenCalled();
});
it("workshop refuses a provider sentinel without customer or mapping mutations", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const f = workshopFixture("returned");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow("NEXT_REDIRECT:/checkout/support");
  expect(f.retrieve).toHaveBeenCalledOnce();
  expect(f.create).not.toHaveBeenCalled();
  expect(f.save).not.toHaveBeenCalled();
  expect(f.session).not.toHaveBeenCalled();
});
it.each(["fresh", "live", "imported"] as const)(
  "Workshop keeps fresh customer creation for a %s buyer",
  async (kind) => {
    const f = workshopFixture(kind);
    await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
      "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
    );
    expect(f.session.mock.calls[0]?.[0]).toMatchObject({
      customer_creation: "always",
      customer_email: "person@example.test",
      metadata: { userId: "new_person" },
    });
    expect(f.session.mock.calls[0]?.[0]).not.toHaveProperty("customer");
    expect(f.create).not.toHaveBeenCalled();
    expect(f.update).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.retrieve).toHaveBeenCalledTimes(kind === "fresh" ? 0 : 1);
  },
);
it.each(["foreign", "deleted"] as const)(
  "Workshop %s customer mapping falls back to fresh guest Checkout",
  async (kind) => {
    const f = workshopFixture(kind);
    await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
      "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
    );
    expect(f.session.mock.calls[0]?.[0]).toMatchObject({
      customer_creation: "always",
      customer_email: "person@example.test",
    });
    expect(f.create).not.toHaveBeenCalled();
    expect(f.retrieve).toHaveBeenCalledTimes(kind === "foreign" ? 0 : 1);
  },
);
it("Workshop transient retrieve failure goes to plain support, not a raw action error", async () => {
  const f = workshopFixture("retrieve-error");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow("NEXT_REDIRECT:/checkout/support");
  expect(f.session).not.toHaveBeenCalled();
  expect(f.create).not.toHaveBeenCalled();
});
it("Workshop mapping mismatch goes to support, never a raw action error", async () => {
  const f = workshopFixture("mismatch");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow("NEXT_REDIRECT:/checkout/support");
  expect(f.session).not.toHaveBeenCalled();
  expect(f.create).not.toHaveBeenCalled();
});
it("a signed-in Workshop buyer without email still starts fresh Checkout", async () => {
  const f = workshopFixture("fresh");
  deps.user.mockResolvedValue({ id: "new_person", email: null });
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  expect(f.session.mock.calls[0]?.[0]).toMatchObject({ customer_creation: "always" });
  expect(f.session.mock.calls[0]?.[0]).not.toHaveProperty("customer_email");
});
it("Workshop keys are scoped to complete fixed parameters, never membership creation", async () => {
  const f = workshopFixture("imported");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  const first = f.session.mock.calls[0]?.[1].idempotencyKey;
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  expect(f.session.mock.calls[1]?.[1].idempotencyKey).toBe(first);
  deps.user.mockResolvedValue({ id: "new_person", email: "changed@example.test" });
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  expect(f.session.mock.calls[2]?.[1].idempotencyKey).not.toBe(first);
  expect(first).toMatch(/^workshop-checkout:v2:[a-f0-9]{64}$/);
  expect(f.create).not.toHaveBeenCalled();
});
it("Workshop uses the validated preview origin for both return URLs", async () => {
  const f = workshopFixture("live");
  deps.checkoutOrigin.mockReturnValue("https://preview.synthetic.invalid");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  expect(f.session.mock.calls[0]?.[0]).toMatchObject({
    success_url: expect.stringMatching(/^https:\/\/preview.synthetic.invalid\//),
    cancel_url: expect.stringMatching(/^https:\/\/preview.synthetic.invalid\//),
  });
  expect(deps.checkoutOrigin).toHaveBeenCalled();
});
it("Workshop equivalent Origin retries keep identical parameters and idempotency", async () => {
  const f = workshopFixture("live");
  deps.origin.mockReturnValue("http://localhost:3000");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  deps.origin.mockReturnValue("http://127.0.0.1:3000");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  expect(f.session.mock.calls[1]).toEqual(f.session.mock.calls[0]);
});
it("membership mapping refusal releases its sessionless reservation before the support redirect", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3008");
  let fields: Record<string, unknown> = {},
    writes = 0;
  const transaction = {
    select: () => ({ from: () => ({ where: () => ({ for: async () => [{ fields }] }) }) }),
    update: () => ({
      set: (change: { fields: Record<string, unknown> }) => ({
        where: async () => {
          fields = change.fields;
          writes++;
        },
      }),
    }),
  };
  const create = vi.fn();
  const db = {
    transaction: async (work: (tx: typeof transaction) => Promise<unknown>) => work(transaction),
    query: {
      merchantAccount: { findFirst: async () => ({ id: "ma_synthetic", status: 1 }) },
      merchantCustomer: {
        findFirst: async () => ({
          id: "mc_synthetic",
          userId: "erased",
          merchantAccountId: "ma_synthetic",
          identifier: "cus_synthetic",
          status: 1,
          createdAt: null,
        }),
      },
    },
  };
  deps.database.mockReturnValue(db);
  deps.services.mockReturnValue({
    db,
    configuration: { live: false },
    adapter: { createMerchantCustomer: vi.fn() },
    payments: {
      stripe: {
        products: { retrieve: async () => ({ metadata: { site: "egghead.io" } }) },
        customers: { create, retrieve: vi.fn(), update: vi.fn() },
        checkout: { sessions: { create } },
      },
    },
  });
  deps.subscription.mockResolvedValue(null);
  deps.product.mockResolvedValue({ id: "synthetic", prices: [{ id: "synthetic" }] });
  deps.organization.mockResolvedValue({ organization: { id: "org_synthetic" } });
  deps.price.mockResolvedValue({
    stripePrice: {
      id: "price_synthetic",
      product: EGGHEAD_STRIPE_CATALOGUE.products[0],
      recurring: { interval: "month" },
      livemode: false,
    },
    merchantProduct: {
      merchantAccountId: "ma_synthetic",
      identifier: EGGHEAD_STRIPE_CATALOGUE.products[0],
    },
  });
  await expect(
    createMembershipCheckout({
      user: { id: "person", email: "person@example.test" },
      productId: "synthetic",
      priceId: "synthetic",
      quantity: 1,
      country: "US",
      requestOrigin: "http://localhost:3008",
    }),
  ).rejects.toBeInstanceOf(ErasureSentinelRefusal);
  expect(writes).toBe(2);
  expect(readCheckoutReservation(fields[CHECKOUT_RESERVATION_FIELD])).toBeNull();
  expect(create).not.toHaveBeenCalled();
});
it("guest workshop checkout remains a new guest checkout, without searching or linking erased history", async () => {
  const f = workshopFixture("guest");
  await expect(startWorkshopCheckout(f.form)).rejects.toThrow(
    "NEXT_REDIRECT:https://checkout.synthetic.invalid/session",
  );
  expect(f.session.mock.calls[0]?.[0]).toMatchObject({ customer_creation: "always" });
  expect(f.ownMapping).not.toHaveBeenCalled();
  expect(f.create).not.toHaveBeenCalled();
  expect(f.lookup).not.toHaveBeenCalled();
});
