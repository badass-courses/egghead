import { resolveDiscount } from "@egghead/discounts/catalog";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { membershipCustomerMetadata } from "@egghead/core/membership-offer";
import { fulfillMembershipCheckout } from "../../src/subscriptions/checkout-fulfillment";

const calls = vi.hoisted(() => ({
  transaction: vi.fn(),
  invoice: vi.fn(),
  invoices: vi.fn(),
  plans: vi.fn(),
  imported: vi.fn(),
  announced: vi.fn(),
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getMembershipServices: () => ({
    configuration: { live: true },
    payments: {
      stripe: {
        invoices: { retrieve: calls.invoice, list: calls.invoices },
        customers: {
          list: async () => ({ data: [{ id: "cus_legacy" }], has_more: false }),
          search: async () => ({ data: [], has_more: false }),
          retrieve: async (id: string) => ({ id, balance: 0 }),
        },
        subscriptions: { list: calls.plans },
      },
    },
  }),
}));
vi.mock("../../src/subscriptions/write-policy", () => ({
  assertMembershipWritesAllowed: () => {},
}));
// Fulfilment reads the buyer's stored address (PR 230 r3) before billing,
// with the writer's reviewed locking read by id (PR 230 r8).
const storedBuyer = {
  limit: () => ({ for: async () => [{ id: "buyer", email: "buyer@example.invalid" }] }),
};
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: () => ({
    transaction: calls.transaction,
    select: () => ({ from: () => ({ where: () => storedBuyer }) }),
  }),
}));
vi.mock("../../src/subscriptions/checkout-receipts", () => ({
  hasCheckoutReceipt: calls.announced,
}));
vi.mock("../../src/subscriptions/status", () => ({
  hasImportedSubscriptionAccess: calls.imported,
}));

const signed = {
  id: "cs_live_synthetic",
  customer: "cus_new",
  subscription: "sub_new",
  livemode: true,
};
const snapshot = {
  stripeSubscriptionId: signed.subscription,
  stripeCustomerId: signed.customer,
  seats: 1,
  status: "active",
  currentPeriodEnd: 1999999999,
  event: { id: "evt_synthetic", createdAt: 10, observedAt: 11, kind: "checkout" },
} as const;
const userId = "buyer";
const metadata = {
  site: "egghead.io",
  userId,
  organizationId: "org",
  egghead_owner: "cb",
  productId: "egghead-pro",
  priceId: "egghead-pro-annual",
  bulk: "false",
  egghead_checkout: "membership-v1",
  egghead_checkout_id: "67b90cae-38f5-432f-9d2e-db8ef844438d",
};
const plan = {
  id: signed.subscription,
  customer: signed.customer,
  livemode: true,
  metadata,
  status: "active",
  items: {
    has_more: false,
    data: [
      {
        quantity: 1,
        price: {
          id: "price_annual",
          product: "prod_plan",
          currency: "usd",
          livemode: true,
          recurring: { interval: "year", interval_count: 1 },
        },
      },
    ],
  },
};
const expanded = {
  id: signed.id,
  mode: "subscription",
  status: "complete",
  payment_status: "paid",
  currency: "usd",
  client_reference_id: userId,
  livemode: true,
  amount_total: 15000,
  amount_subtotal: 15000,
  metadata,
  customer: {
    id: signed.customer,
    email: "buyer@example.invalid",
    metadata: membershipCustomerMetadata(userId),
    livemode: true,
  },
  subscription: plan,
};
const fulfill = () => fulfillMembershipCheckout(signed, snapshot, expanded);
beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "1");
  vi.stubEnv("EGGHEAD_PRO_PRODUCT", "prod_plan");
  vi.stubEnv("EGGHEAD_PRO_ANNUAL_PRICE", "price_annual");
  calls.announced.mockResolvedValue(false);
  calls.imported.mockResolvedValue(false);
  calls.transaction.mockResolvedValue("committed");
  calls.plans.mockImplementation(async ({ customer }) => ({
    has_more: false,
    data: customer === signed.customer ? [plan] : [],
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it("holds a second payment on Rails between opening checkout and delivery before any grant", async () => {
  calls.plans.mockImplementation(async ({ customer }) => ({
    has_more: false,
    data:
      customer === signed.customer
        ? [plan]
        : [{ ...plan, id: "sub_old", customer, metadata: { site: "egghead.io" } }],
  }));
  await expect(fulfill()).rejects.toMatchObject({ code: "checkout-billing-overlap" });
  expect(calls.transaction).not.toHaveBeenCalled();
});
it("holds a paid buyer whose ended plan still owes money, before any grant", async () => {
  const ended = { id: "sub_old", customer: "cus_legacy", status: "canceled", ended_at: 5 };
  calls.plans.mockImplementation(async ({ customer }) => ({
    has_more: false,
    data:
      customer === signed.customer
        ? [plan]
        : [{ ...plan, ...ended, metadata: { site: "egghead.io" } }],
  }));
  calls.invoices.mockImplementation(async ({ status }) => ({
    has_more: false,
    data: status === "open" ? [{ id: "in_open" }] : [],
  }));
  await expect(fulfill()).rejects.toMatchObject({ code: "checkout-billing-overlap" });
  expect(calls.invoices).toHaveBeenCalledWith({ customer: "cus_legacy", status: "open", limit: 1 });
  expect(calls.transaction).not.toHaveBeenCalled();
});
it("holds a new imported grant even when only the paid Stripe subscription exists", async () => {
  calls.imported.mockResolvedValue(true);
  await expect(fulfill()).rejects.toMatchObject({ code: "checkout-billing-overlap" });
  expect(calls.transaction).not.toHaveBeenCalled();
});
it("retries a transient history failure and only then starts the local transaction", async () => {
  calls.plans.mockRejectedValueOnce(new Error("read unavailable"));
  await expect(fulfill()).rejects.toThrow("read unavailable");
  expect(calls.transaction).not.toHaveBeenCalled();
  await expect(fulfill()).resolves.toBe("committed");
  expect(calls.transaction).toHaveBeenCalledTimes(1);
});
it("an already announced delivery still checks the payment but ignores later plan history", async () => {
  calls.announced.mockResolvedValue(true);
  await expect(fulfill()).resolves.toBe("committed");
  expect(calls.plans).not.toHaveBeenCalled();
  vi.stubEnv("EGGHEAD_PRO_ANNUAL_PRICE", "price_other");
  await expect(fulfill()).rejects.toMatchObject({ code: "checkout-buyer-unverified" });
  expect(calls.transaction).toHaveBeenCalledTimes(1);
});

function discountedCheckout() {
  const terms = resolveDiscount(
    "sale",
    "annual",
    "US",
    {
      EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1",
      EGGHEAD_PRO_DISCOUNTS: JSON.stringify([
        {
          selection: "sale",
          interval: "annual",
          coupon: "synthetic",
          amount: { amountOffCents: 999 },
          duration: { kind: "once" },
          expiresAt: 2000,
        },
      ]),
    },
    1000000,
  );
  if (!terms) throw new Error("Missing discount");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "0");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
  vi.stubEnv("EGGHEAD_PRO_DISCOUNTS", undefined);
  const stamp = { ...metadata, country: "US", egghead_discount: JSON.stringify(terms) };
  const session = {
    ...expanded,
    created: 1000,
    payment_method_types: ["card"],
    amount_total: 14001,
    metadata: stamp,
    subscription: { ...plan, metadata: stamp, discounts: [] },
    invoice: "invoice",
    total_details: { amount_tax: 0, amount_discount: 999 },
  };
  const coupon = {
    id: "synthetic",
    livemode: true,
    amount_off: 999,
    currency: "usd",
    percent_off: null,
    duration: "once",
    duration_in_months: null,
  };
  const invoice = {
    id: "invoice",
    status: "paid",
    billing_reason: "subscription_create",
    livemode: true,
    customer: signed.customer,
    subscription: signed.subscription,
    currency: "usd",
    subtotal: 15000,
    total: 14001,
    amount_paid: 14001,
    amount_remaining: 0,
    starting_balance: 0,
    ending_balance: 0,
    discounts: [
      {
        id: "discount",
        promotion_code: null,
        coupon,
        subscription: signed.subscription,
        end: null,
      },
    ],
    total_discount_amounts: [{ amount: 999, discount: "discount" }],
  };
  return { session, invoice };
}

it("delivers the original paid offer after sales close and revalidates it on replay", async () => {
  const { session, invoice } = discountedCheckout();
  calls.invoice.mockResolvedValue(invoice);
  const deliver = () => fulfillMembershipCheckout(signed, snapshot, session);
  await expect(deliver()).resolves.toBe("committed");
  expect(calls.invoice).toHaveBeenCalledWith("invoice", { expand: ["discounts"] });
  calls.announced.mockResolvedValue(true);
  await expect(deliver()).resolves.toBe("committed");
  calls.invoice.mockResolvedValue({ ...invoice, amount_paid: 14000 });
  await expect(deliver()).rejects.toMatchObject({ code: "checkout-offer-mismatch" });
  expect(calls.transaction).toHaveBeenCalledTimes(2);
});

it.each([
  { payment_status: "paid", amount_paid: 13001, starting_balance: -1000, ending_balance: 0 },
  { payment_status: "paid", amount_paid: 0, starting_balance: -14001, ending_balance: 0 },
  {
    payment_status: "no_payment_required",
    amount_paid: 0,
    starting_balance: -15000,
    ending_balance: -999,
  },
])(
  "delivers a discounted order with $starting_balance starting credit and $amount_paid collected",
  async ({ payment_status, ...settlement }) => {
    const { session, invoice } = discountedCheckout();
    calls.invoice.mockResolvedValue({ ...invoice, ...settlement });
    await expect(
      fulfillMembershipCheckout(signed, snapshot, { ...session, payment_status }),
    ).resolves.toBe("committed");
    expect(calls.transaction).toHaveBeenCalledOnce();
  },
);

it.each([
  { amount_paid: 13001 },
  { amount_paid: 13001, starting_balance: 1000 },
  { amount_paid: 13001, starting_balance: -1000, ending_balance: -1 },
  { amount_paid: 13001, starting_balance: -1000, amount_remaining: 1 },
  { amount_paid: 0, starting_balance: -14001, status: "open" },
])("holds an unverified discounted invoice before granting access %j", async (patch) => {
  const { session, invoice } = discountedCheckout();
  await expect(
    fulfillMembershipCheckout(signed, snapshot, {
      ...session,
      invoice: { ...invoice, ...patch },
    }),
  ).rejects.toMatchObject({ code: "checkout-offer-mismatch" });
  expect(calls.transaction).not.toHaveBeenCalled();
});

it("requires full credit coverage for a checkout marked no payment required", async () => {
  const { session, invoice } = discountedCheckout();
  const payment_status = "no_payment_required";
  calls.invoice.mockResolvedValue({ ...invoice, amount_paid: 13001, starting_balance: -1000 });
  await expect(
    fulfillMembershipCheckout(signed, snapshot, { ...session, payment_status }),
  ).rejects.toMatchObject({ code: "checkout-offer-mismatch" });
  await expect(
    fulfillMembershipCheckout(signed, snapshot, { ...expanded, payment_status }),
  ).rejects.toMatchObject({ code: "checkout-buyer-unverified" });
  expect(calls.transaction).not.toHaveBeenCalled();
});

it("fulfills an untagged paid bulk Pro checkout with team checkout off", async () => {
  vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
  const legacy = { ...metadata, bulk: "true" };
  const item = plan.items.data[0];
  if (!item) throw new Error("missing recurring price");
  const subscription = {
    ...plan,
    metadata: legacy,
    items: { has_more: false, data: [{ ...item, quantity: 5 }] },
  };
  const paid = {
    ...expanded,
    metadata: legacy,
    amount_total: 71000,
    amount_subtotal: 71000,
    subscription,
  };
  const deliver = (tags: object) =>
    fulfillMembershipCheckout(
      signed,
      { ...snapshot, seats: 5 },
      { ...paid, metadata: { ...legacy, ...tags } },
    );
  await expect(deliver({})).resolves.toBe("committed");
  await expect(deliver({ egghead_team: "team-volume-v1" })).rejects.toMatchObject({
    code: "checkout-buyer-unverified",
  });
  await expect(deliver({ bulk: "false" })).rejects.toMatchObject({
    code: "checkout-buyer-unverified",
  });
  expect(calls.transaction).toHaveBeenCalledTimes(1);
});
