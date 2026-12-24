import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { discountKey, resolveDiscount } from "@egghead/discounts/catalog";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClaimedSignupCheckout } from "../../src/signup/native-signup-intent-store";

// An open Checkout session accepts one card after another (card testing,
// 2026-12-23), so every signup session closes as soon as Stripe allows. The
// expiry is reserved on the intent before the create that carries it.
const io = vi.hoisted(() => ({ services: vi.fn(), open: vi.fn(), create: vi.fn() }));
vi.mock("../../src/subscriptions/catalog", () => ({
  getMembershipServices: io.services,
  getActiveMembershipProduct: vi.fn(),
}));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: vi.fn(),
  getMembershipSqlClient: vi.fn(),
}));
vi.mock("../../src/subscriptions/builder-payments", () => ({
  builderSignupCheckout: io.open,
  expireBuilderSignupCheckout: vi.fn(),
}));
import {
  signupSessionPorts,
  type SignupAttemptStore,
} from "../../src/signup/native-signup-checkout-runtime";
import { getMembershipServices } from "../../src/subscriptions/catalog";

const NOW = 1_798_000_000;
const intentId = "11111111-2222-4333-8444-555555555555";
const email = "buyer@example.invalid";
const order = { priceId: "egghead-pro-monthly", stripePriceId: "price_monthly", country: "US" };
const row = {
  selection: "coupon:SAVE",
  interval: "monthly",
  coupon: "synthetic",
  amount: { percentOff: 20 },
  duration: { kind: "once" },
  // The offer itself ends a week out: the session's expiry never moves it.
  expiresAt: NOW + 7 * 24 * 60 * 60,
};
const claimed: ClaimedSignupCheckout = {
  identityHmac: "c".repeat(64),
  intentId,
  emailNormalized: email,
  attempt: 3,
  expiresAt: new Date((NOW + 86_400) * 1000),
  step: { kind: "open" },
};

function setup(live: boolean, reserve = true) {
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  const metadata: { current: Record<string, string> } = { current: {} };
  const customer = () => ({
    id: "cus_guest",
    email,
    balance: 0,
    livemode: live,
    metadata: metadata.current,
  });
  Object.assign(stripe.customers, {
    create: async (body: { metadata: Record<string, string> }) => {
      metadata.current = body.metadata;
      return customer();
    },
    retrieve: async () => customer(),
  });
  Object.assign(stripe.checkout.sessions, { create: io.create });
  io.services.mockReturnValue({ payments: { stripe }, configuration: { live } });
  const reserveExpiry = vi.fn(async () => reserve);
  const store: SignupAttemptStore = {
    begin: async () => null,
    pin: async () => true,
    record: async () => true,
    current: async () => null,
    reserveExpiry,
  };
  const services = getMembershipServices();
  if (!services) throw new Error("Missing services");
  const env = {
    EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1",
    EGGHEAD_PRO_DISCOUNTS: JSON.stringify([row]),
  };
  const terms = resolveDiscount(row.selection, "monthly", "US", env, NOW * 1000);
  if (!terms) throw new Error("Missing discount");
  const key = discountKey(terms);
  const quote = {
    selection: row.selection,
    key,
    interval: "monthly",
    total: terms.total,
  } as const;
  return {
    reserveExpiry,
    terms,
    quote,
    ports: signupSessionPorts(services, intentId, "https://egghead.example", store, terms),
  };
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  const session = {
    id: "cs_test_1",
    url: "https://checkout.stripe.com/c/pay/cs_test_1",
    expires_at: NOW + 1860,
    livemode: false,
  };
  io.open.mockResolvedValue({ ...session, livemode: true });
  io.create.mockResolvedValue(session);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const EXPIRY = NOW + 31 * 60;

it.each(["full price", "discounted"] as const)(
  "a live %s create reserves a 31-minute expiry and sends the builder exactly that",
  async (offer) => {
    const { ports, reserveExpiry, quote, terms } = setup(true);
    const discounted = offer === "discounted";
    const owner = discounted ? { ...claimed, quote } : claimed;
    const pinned = discounted ? { ...order, discountKey: quote.key } : order;
    expect(await ports.create(owner, pinned)).toBe("cs_test_1");
    expect(reserveExpiry).toHaveBeenCalledExactlyOnceWith(owner, EXPIRY);
    expect(io.open).toHaveBeenCalledExactlyOnceWith({
      action: "signup-checkout",
      signupIntentId: intentId,
      attempt: 3,
      email,
      ...order,
      expiresAt: EXPIRY,
      ...(discounted ? { discount: { selection: quote.selection, key: quote.key } } : {}),
    });
    // The offer keeps its own end date, a week later than this session's.
    expect(terms.expiresAt).toBe(row.expiresAt);
  },
);

it.each(["full price", "discounted"] as const)(
  "a test-mode %s session carries the same expiry and its attempt number",
  async (offer) => {
    const { ports, quote } = setup(false);
    const discounted = offer === "discounted";
    await ports.create(
      discounted ? { ...claimed, quote } : claimed,
      discounted ? { ...order, discountKey: quote.key } : order,
    );
    expect(io.create.mock.calls[0]?.[0]).toMatchObject({
      expires_at: EXPIRY,
      metadata: { signup_attempt: "3" },
    });
    expect(io.create.mock.calls[0]?.[1]).toEqual({
      idempotencyKey: `egghead-signup-checkout:${intentId}:3`,
    });
  },
);

it("a replay sends the expiry reserved before it, and reserves nothing new", async () => {
  const { ports, reserveExpiry } = setup(true);
  const deadline = NOW + 1830;
  await ports.create({ ...claimed, step: { kind: "recover", order, deadline } }, order);
  expect(reserveExpiry).not.toHaveBeenCalled();
  expect(io.open).toHaveBeenCalledWith(expect.objectContaining({ expiresAt: deadline }));
});

it("a click that lost its attempt sends nothing", async () => {
  const { ports } = setup(true, false);
  expect(await ports.create(claimed, order)).toBeNull();
  expect(io.open).not.toHaveBeenCalled();
});
