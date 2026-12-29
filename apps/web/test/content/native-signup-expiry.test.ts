import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { discountKey, resolveDiscount } from "@egghead/discounts/catalog";
import { signupGuestCustomerMetadata } from "@egghead/core/membership-offer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClaimedSignupCheckout } from "../../src/signup/native-signup-intent-store";

// An open Checkout session accepts one card after another (card testing,
// 2026-12-23), so every signup session closes as soon as Stripe allows. The
// expiry is reserved on the intent before the create that carries it.
const io = vi.hoisted(() => ({
  services: vi.fn(),
  open: vi.fn(),
  create: vi.fn(),
  retrieve: vi.fn(),
  list: vi.fn(),
  sessions: vi.fn(),
  close: vi.fn(),
}));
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
  expireBuilderSignupCheckout: io.close,
}));
import { openSignupSession } from "../../src/signup/native-signup-checkout";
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

function setup(live: boolean, returnTo?: string) {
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
    list: io.list,
  });
  Object.assign(stripe.checkout.sessions, {
    create: io.create,
    retrieve: io.retrieve,
    list: io.sessions,
  });
  io.services.mockReturnValue({ payments: { stripe }, configuration: { live } });
  const store = {
    begin: vi.fn(async () => null),
    pin: vi.fn(async () => true),
    record: vi.fn(async () => true),
    current: vi.fn(async () => null),
    reserveExpiry: vi.fn(async () => true),
  } satisfies SignupAttemptStore;
  const services = getMembershipServices();
  if (!services) throw new Error("Missing services");
  const env = {
    EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: "1",
  };
  const terms = resolveDiscount(row.selection, "monthly", "US", [row], env, NOW * 1000);
  if (!terms) throw new Error("Missing discount");
  const key = discountKey(terms);
  const quote = {
    selection: row.selection,
    key,
    interval: "monthly",
    total: terms.total,
  } as const;
  return {
    store,
    terms,
    quote,
    ports: {
      ...signupSessionPorts(
        services,
        intentId,
        "https://egghead.example",
        store,
        terms,
        undefined,
        returnTo,
      ),
      billingElsewhere: async () => false,
    },
  };
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  // No click here has a session to look for.
  io.list.mockRejectedValue(new Error("unexpected lookup"));
  const session = {
    id: "cs_test_1",
    url: "https://checkout.stripe.com/c/pay/cs_test_1",
    expires_at: NOW + 35 * 60,
    livemode: false,
  };
  // Stripe refuses a new session that would close within 30 minutes.
  const taken = (expiry: number | undefined) => {
    if (expiry !== undefined && expiry < NOW + 30 * 60) throw new Error("expires_at too near");
  };
  io.open.mockImplementation(async (body: { expiresAt?: number }) => {
    taken(body.expiresAt);
    return { ...session, livemode: true };
  });
  io.create.mockImplementation(async (body: { expires_at?: number }) => {
    taken(body.expires_at);
    return session;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const EXPIRY = NOW + 35 * 60;
/** Stripe's later read of the session the builder made. */
const live = (expires_at: number) => ({
  id: "cs_test_1",
  url: "https://checkout.stripe.com/c/pay/cs_test_1",
  status: "open",
  client_reference_id: intentId,
  metadata: {
    signup_intent_id: intentId,
    priceId: order.priceId,
    stripePriceId: order.stripePriceId,
  },
  subscription: null as string | null,
  payment_intent: null as string | null,
  created: NOW,
  expires_at,
  livemode: true,
});

it.each(["full price", "discounted"] as const)(
  "a live %s create sends the builder exactly the reserved expiry",
  async (offer) => {
    const { ports, quote, terms } = setup(true);
    const discounted = offer === "discounted";
    const owner = discounted ? { ...claimed, quote } : claimed;
    const pinned = discounted ? { ...order, discountKey: quote.key } : order;
    expect(await ports.create(owner, pinned, EXPIRY)).toBe("cs_test_1");
    expect(io.open).toHaveBeenCalledExactlyOnceWith({
      action: "signup-checkout",
      signupIntentId: intentId,
      attempt: 3,
      email,
      ...order,
      expiresAt: EXPIRY,
      ...(discounted
        ? {
            discount: {
              selection: quote.selection,
              key: quote.key,
              snapshot: JSON.stringify(terms),
            },
          }
        : {}),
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
      EXPIRY,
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

it("the lesson goes to the builder with the order, and into neither the pin nor a click without one", async () => {
  const { ports, store } = setup(true, "/lessons/first");
  io.retrieve.mockResolvedValue(live(EXPIRY));
  expect((await openSignupSession(claimed, order, ports)).kind).toBe("opened");
  expect(io.open).toHaveBeenCalledExactlyOnceWith({
    ...request,
    expiresAt: EXPIRY,
    returnTo: "/lessons/first",
  });
  // An earlier release refuses a pinned order with a field it doesn't know.
  expect(store.pin).toHaveBeenCalledExactlyOnceWith(claimed, order);
  io.open.mockClear();
  await setup(true).ports.create(claimed, order, EXPIRY);
  expect(io.open.mock.calls[0]?.[0]).not.toHaveProperty("returnTo");
});

it("a test-mode page leads back to the lesson from both addresses", async () => {
  await setup(false, "/lessons/first").ports.create(claimed, order, EXPIRY);
  expect(io.create.mock.calls[0]?.[0]).toMatchObject({
    success_url:
      "https://egghead.example/signup/thanks?session_id={CHECKOUT_SESSION_ID}&returnTo=%2Flessons%2Ffirst",
    cancel_url:
      "https://egghead.example/pricing?checkout=individual&cancelled=1&returnTo=%2Flessons%2Ffirst",
  });
});

it("a click reserves 35 minutes, pins, then sends that expiry and records the session that has it", async () => {
  const { ports, store } = setup(true);
  io.retrieve.mockResolvedValue(live(EXPIRY));
  expect((await openSignupSession(claimed, order, ports)).kind).toBe("opened");
  expect(store.reserveExpiry).toHaveBeenCalledExactlyOnceWith(claimed, EXPIRY);
  expect(io.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expiresAt: EXPIRY }));
  // Each step once, in this order.
  const sequence = [store.reserveExpiry, store.pin, io.open, io.retrieve, store.record].flatMap(
    (step) => step.mock.invocationCallOrder,
  );
  expect(sequence).toHaveLength(5);
  expect(sequence).toEqual(sequence.toSorted((a = 0, b = 0) => a - b));
});

/** What a live replay of attempt 3 sends the builder. */
const request = {
  action: "signup-checkout",
  signupIntentId: intentId,
  attempt: 3,
  email,
  ...order,
};

it.each([undefined, NOW + 86_400])(
  "Stripe's own expiry decides, whatever the builder's reply says (%s)",
  async (expires_at) => {
    const { ports, store } = setup(true);
    io.open.mockResolvedValue({ id: "cs_test_1", expires_at });
    io.retrieve.mockResolvedValue(live(EXPIRY));
    expect((await openSignupSession(claimed, order, ports)).kind).toBe("opened");
    expect(store.record).toHaveBeenCalledExactlyOnceWith(
      claimed,
      expect.objectContaining({ id: "cs_test_1", expiresAt: new Date(EXPIRY * 1000) }),
    );
  },
);

it("a reply the parser refuses records nothing, and the next click replays the same request", async () => {
  const { ports, store } = setup(true);
  io.open.mockRejectedValueOnce(new Error("Membership payments are unavailable"));
  await expect(openSignupSession(claimed, order, ports)).rejects.toThrow("unavailable");
  expect(store.record).not.toHaveBeenCalled();
  io.retrieve.mockResolvedValue(live(EXPIRY));
  // The next claim reads back exactly what the first click reserved and pinned.
  expect(store.reserveExpiry).toHaveBeenCalledExactlyOnceWith(claimed, EXPIRY);
  expect(store.pin).toHaveBeenCalledExactlyOnceWith(claimed, order);
  const next = { ...claimed, step: { kind: "recover", order, deadline: EXPIRY } } as const;
  expect((await openSignupSession(next, order, ports)).kind).toBe("opened");
  expect(io.open.mock.calls).toEqual([
    [{ ...request, expiresAt: EXPIRY }],
    [{ ...request, expiresAt: EXPIRY }],
  ]);
  expect(store.record).toHaveBeenCalledOnce();
  expect(store.reserveExpiry).toHaveBeenCalledOnce();
});

it.each([1, 2])(
  "a click past the replay window that finds %i paid session(s) is already paid and touches nothing",
  async (paid) => {
    const { ports, store } = setup(true);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Attempt 1's session, and perhaps attempt 2's. This click is on attempt 3,
    // which reserved another expiry.
    io.list.mockResolvedValue({
      has_more: false,
      data: [
        { id: "cus_guest", email, livemode: true, metadata: signupGuestCustomerMetadata(intentId) },
      ],
    });
    const sessions = [1, 2].slice(0, paid).map((attempt) =>
      Object.assign(live(NOW - 600), {
        id: `cs_live_${attempt}`,
        status: "complete",
        metadata: { signup_intent_id: intentId, signup_attempt: String(attempt) },
      }),
    );
    io.sessions.mockResolvedValue({ has_more: false, data: sessions });
    const step = { kind: "recover", order, deadline: NOW + 1500 } as const;
    expect(await openSignupSession({ ...claimed, attempt: 3, step }, order, ports)).toEqual({
      kind: "refused",
      reason: "already-paid",
    });
    for (const untouched of [io.retrieve, io.close, io.open, ...Object.values(store)])
      expect(untouched).not.toHaveBeenCalled();
    // No expiry mismatch. The daily job reports a double charge, not each click.
    expect(log).not.toHaveBeenCalled();
  },
);

/** One Stripe read, `ahead` seconds in front of web's clock. */
const stripeClock = (ahead: number) => ({
  data: [],
  has_more: false,
  lastResponse: { headers: { date: new Date((NOW + ahead) * 1000).toUTCString() } },
});

/** Alerts about a clock repeat every five minutes. Each test starts later. */
let uptime = 0;
const later = (minutes: number) => {
  uptime += minutes * 60_000;
  vi.spyOn(performance, "now").mockReturnValue(uptime);
};

it.each([true, false])(
  "a create Stripe finds too near its expiry asks for a retry and measures the clocks (live %s)",
  async (isLive) => {
    later(60);
    const { ports, store } = setup(isLive);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const create = isLive ? io.open : io.create;
    // The builder's reply never says why. Web's clock is six minutes behind.
    create.mockRejectedValue(new Error("Membership payments are unavailable"));
    io.list.mockResolvedValue(stripeClock(360));
    expect(await openSignupSession(claimed, order, ports)).toEqual({
      kind: "refused",
      reason: "checkout-retry",
    });
    expect(create).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([
      [
        '[egghead-subscriptions] alert=signup-web-clock-behind {"secondsLeft":1740,"webClockBehindSeconds":360}',
      ],
    ]);
    // The attempt stays reserved and pinned: a create may still have landed.
    expect(store.reserveExpiry).toHaveBeenCalledExactlyOnceWith(claimed, EXPIRY);
    expect(store.pin).toHaveBeenCalledExactlyOnceWith(claimed, order);
    expect(store.record).not.toHaveBeenCalled();
    expect(store.begin).not.toHaveBeenCalled();
  },
);

it("a slow clock refuses every click and alerts at most every five minutes; a slow trip alerts each time", async () => {
  later(60);
  const { ports } = setup(true);
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  io.open.mockRejectedValue(new Error("Membership payments are unavailable"));
  const retry = async (deadline: number) =>
    expect(
      await openSignupSession(
        { ...claimed, step: { kind: "recover", order, deadline } },
        order,
        ports,
      ),
    ).toEqual({ kind: "refused", reason: "checkout-retry" });
  const codes = () => log.mock.calls.map(([line]) => /alert=([a-z-]+)/.exec(String(line))?.[1]);
  io.list.mockResolvedValue(stripeClock(360));
  await retry(EXPIRY);
  await retry(EXPIRY);
  later(4);
  await retry(EXPIRY);
  expect(codes()).toEqual(["signup-web-clock-behind"]);
  later(1);
  await retry(EXPIRY);
  expect(codes()).toEqual(["signup-web-clock-behind", "signup-web-clock-behind"]);
  // Clocks under a minute apart: this replay just left it late.
  log.mockClear();
  io.list.mockResolvedValue(stripeClock(59));
  await retry(NOW + 1801);
  await retry(NOW + 1801);
  expect(codes()).toEqual(["signup-session-expiry-too-near", "signup-session-expiry-too-near"]);
  io.list.mockResolvedValue(stripeClock(60));
  later(5);
  await retry(NOW + 1801);
  expect(codes().at(-1)).toBe("signup-web-clock-behind");
});

it("a create that failed with enough time left at Stripe keeps its own error", async () => {
  const { ports } = setup(true);
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const failed = async () =>
    expect(openSignupSession(claimed, order, ports)).rejects.toThrow("unavailable");
  later(60);
  io.open.mockRejectedValue(new Error("Membership payments are unavailable"));
  // Exactly 30 minutes left is enough for Stripe. One second less is not.
  io.list.mockResolvedValueOnce(stripeClock(300));
  await failed();
  // Nor is it the clock when Stripe can't be read at all.
  io.list.mockRejectedValueOnce(new Error("Stripe is unavailable"));
  await failed();
  expect(log).not.toHaveBeenCalled();
  io.list.mockResolvedValueOnce(stripeClock(301));
  expect(await openSignupSession(claimed, order, ports)).toEqual({
    kind: "refused",
    reason: "checkout-retry",
  });
  expect(log.mock.calls).toEqual([
    [
      '[egghead-subscriptions] alert=signup-web-clock-behind {"secondsLeft":1799,"webClockBehindSeconds":301}',
    ],
  ]);
  log.mockClear();
  // A reply that names no time would switch all this off, so it says so, at
  // most every five minutes.
  io.list.mockResolvedValue({ data: [], has_more: false, lastResponse: { headers: {} } });
  await failed();
  await failed();
  const unreadable = ["[egghead-subscriptions] alert=signup-stripe-clock-unreadable {}"];
  expect(log.mock.calls).toEqual([unreadable]);
  later(5);
  await failed();
  expect(log.mock.calls).toEqual([unreadable, unreadable]);
});

it("a builder that drops the expiry gets its 24-hour session alerted, closed and refused", async () => {
  const { ports, store } = setup(true);
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  io.retrieve.mockResolvedValue(live(NOW + 86_400));
  io.close.mockResolvedValue("expired");
  expect(await openSignupSession(claimed, order, ports)).toEqual({
    kind: "refused",
    reason: "checkout-closed",
  });
  expect(io.close).toHaveBeenCalledExactlyOnceWith({
    action: "signup-expire",
    signupIntentId: intentId,
    sessionId: "cs_test_1",
  });
  expect(store.record).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("alert=signup-session-expiry-mismatch"),
  );
  expect(JSON.stringify(log.mock.calls)).not.toContain("cs_test_1");
});

it("a mismatched session paid as it closes is already paid; one that cannot be closed fails; both alert", async () => {
  const { ports, store } = setup(true);
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  io.retrieve.mockResolvedValue(live(NOW + 86_400));
  io.close.mockResolvedValueOnce("complete");
  expect(await openSignupSession(claimed, order, ports)).toEqual({
    kind: "refused",
    reason: "already-paid",
  });
  io.close.mockRejectedValueOnce(new Error("Membership payments are unavailable"));
  await expect(openSignupSession(claimed, order, ports)).rejects.toThrow("unavailable");
  const alert = [expect.stringContaining("alert=signup-session-expiry-mismatch")];
  expect(log.mock.calls).toEqual([alert, alert]);
  expect(store.record).not.toHaveBeenCalled();
  expect(store.begin).not.toHaveBeenCalled();
});

it("a replay sends the expiry reserved before it, and reserves nothing new", async () => {
  const { ports, store } = setup(true);
  const deadline = NOW + 1830;
  io.retrieve.mockResolvedValue(live(deadline));
  const owner = { ...claimed, step: { kind: "recover", order, deadline } } as const;
  expect((await openSignupSession(owner, order, ports)).kind).toBe("opened");
  expect(store.reserveExpiry).not.toHaveBeenCalled();
  expect(store.begin).not.toHaveBeenCalled();
  expect(io.open).toHaveBeenCalledExactlyOnceWith({ ...request, expiresAt: deadline });
});

it.each([true, false])(
  "a full-price create from before reserved expiries replays with neither field (live %s)",
  async (isLive) => {
    const { ports, store } = setup(isLive);
    io.retrieve.mockResolvedValue({ ...live(NOW + 86_400), livemode: isLive });
    const owner = { ...claimed, step: { kind: "recover", order } } as const;
    expect((await openSignupSession(owner, order, ports)).kind).toBe("opened");
    expect(store.reserveExpiry).not.toHaveBeenCalled();
    expect(store.begin).not.toHaveBeenCalled();
    const create = isLive ? io.open : io.create;
    expect(create).toHaveBeenCalledOnce();
    if (isLive) expect(io.open).toHaveBeenCalledWith(request);
    else
      expect(io.create.mock.calls[0]?.[1]).toEqual({
        idempotencyKey: `egghead-signup-checkout:${intentId}:3`,
      });
    const sent = JSON.stringify(create.mock.calls[0]?.[0]);
    expect(sent).toContain(intentId);
    expect(sent).not.toMatch(/expiresAt|expires_at|signup_attempt/);
  },
);

it("a recorded session about to close is closed through the builder first; if that fails nothing is created", async () => {
  const { ports, store } = setup(true);
  const reuse = { ...claimed, step: { kind: "reuse", sessionId: "cs_test_1" } } as const;
  io.retrieve.mockResolvedValue(live(NOW + 600));
  expect((await openSignupSession(reuse, order, ports)).kind).toBe("opened");
  expect(io.close).not.toHaveBeenCalled();
  io.retrieve.mockResolvedValue(live(NOW + 599));
  io.close.mockRejectedValueOnce(new Error("Membership payments are unavailable"));
  await expect(openSignupSession(reuse, order, ports)).rejects.toThrow("unavailable");
  expect(io.close).toHaveBeenCalledExactlyOnceWith({
    action: "signup-expire",
    signupIntentId: intentId,
    sessionId: "cs_test_1",
  });
  expect(store.begin).not.toHaveBeenCalled();
  expect(io.open).not.toHaveBeenCalled();
});

// After a declined card Stripe sets `subscription` and leaves `payment_intent` null.
it.each([
  ["a subscription", { subscription: "sub_declined" }],
  ["only a payment intent", { payment_intent: "pi_declined" }],
])("a recorded session about to close that has %s is reused, never closed", async (_, tried) => {
  const { ports, store } = setup(true);
  const reuse = { ...claimed, step: { kind: "reuse", sessionId: "cs_test_1" } } as const;
  io.retrieve.mockResolvedValue({ ...live(NOW + 60), ...tried });
  const result = await openSignupSession(reuse, order, ports);
  expect(result).toMatchObject({ kind: "opened", session: { id: "cs_test_1" } });
  for (const untouched of [io.close, io.open, ...Object.values(store)])
    expect(untouched).not.toHaveBeenCalled();
});

it("a click that lost its attempt pins and sends nothing", async () => {
  const { ports, store } = setup(true);
  store.reserveExpiry.mockResolvedValue(false);
  expect(await openSignupSession(claimed, order, ports)).toEqual({
    kind: "refused",
    reason: "checkout-pending",
  });
  expect(store.pin).not.toHaveBeenCalled();
  expect(io.open).not.toHaveBeenCalled();
});
