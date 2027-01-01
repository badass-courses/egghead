import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pinPaymentOrder } from "../../src/subscriptions/team-attempt";
import { currentTeamQuote, reviewTerms } from "../../src/subscriptions/team-review";
import { openTeamCheckout } from "../../src/subscriptions/team-checkout";
import { TEAM_PRICING, teamPricing, teamSignIn } from "../../src/subscriptions/team-pricing";
import { membershipLogin } from "../../src/subscriptions/individual-pricing";
import { legacyPricingDestination } from "../../src/routing/legacy-redirects";
import { planSignupStartEmail } from "../../src/signup/native-signup-start";
import { sendNativeSignupWelcome, welcomeSignInUrl } from "../../src/signup/native-signup-welcome";
import Pricing from "../../src/app/pricing/page";
import { startNativeSignup, startSubscriptionCheckout } from "../../src/app/pricing/actions";
import SignupCheckout from "../../src/app/signup/checkout/page";
import { reviewSignupLink } from "../../src/app/signup/checkout/review-action";
import { linkCodeIn } from "../../src/signup/link-code";
import { continueNativeSignupCheckout } from "../../src/app/signup/checkout/actions";
import Thanks from "../../src/app/thanks/subscription/page";
import GuestThanks from "../../src/app/signup/thanks/page";
import CheckoutSupport from "../../src/app/checkout/support/page";

const f = vi.hoisted(() => ({
  discounts: vi.fn(),
  writes: vi.fn(),
  user: vi.fn(),
  products: vi.fn(),
  team: vi.fn(),
  memberships: vi.fn(),
  subscription: vi.fn(),
  seat: vi.fn(),
  headers: vi.fn(),
  defer: vi.fn(),
  inbox: vi.fn(),
  route: vi.fn(),
  repeated: vi.fn(),
  reserve: vi.fn(),
  advance: vi.fn(),
  settle: vi.fn(),
  refusal: vi.fn(),
  open: vi.fn(),
  expire: vi.fn(),
  retrieve: vi.fn<(id: string, ...args: unknown[]) => Promise<Record<string, unknown>>>(),
}));
vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("next/headers", () => ({ headers: f.headers }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error("redirect:" + path);
  },
}));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: f.user }));
vi.mock("../../src/coursebuilder/auth-capability", () => ({ isAuthEnabled: () => true }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "https://egghead-web.vercel.app",
}));
vi.mock("../../src/subscriptions/production", () => ({
  productionWriterRequested: () => true,
  productionSalesConfigured: () => true,
}));
vi.mock("../../src/subscriptions/write-policy", () => ({
  membershipWritesAllowed: () => true,
  teamWritesAllowed: f.writes,
  assertTeamWritesAllowed: vi.fn(),
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: f.subscription,
  hasLibraryAccess: async () => false,
  hasCheckoutSeat: f.seat,
}));
vi.mock("../../src/access/evaluate", () => ({
  evaluateContentAccessForUser: async () => ({ granted: false, entitlementTypes: [] }),
}));
vi.mock("../../src/app/profile/actions", () => ({ manageMembership: vi.fn() }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamMembershipForUser: async () => null,
  getOwnedTeamSubscription: f.team,
}));
vi.mock("../../src/subscriptions/billing", async (original) => ({
  ...(await original<object>()),
  getMemberBilling: async () => null,
  getMembershipBillingSummary: async () => null,
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: f.products,
  membershipPrices: (product: { prices: unknown[] }) => product.prices,
  getActiveMembershipProduct: async () => ({ prices: [{ id: "egghead-pro-annual" }] }),
  getMembershipServices: () => ({
    configuration: { live: true },
    adapter: { getProduct: async () => null },
    payments: {
      stripe: {
        checkout: {
          sessions: {
            // Stripe returns the requested id unless the fixture models a mismatch.
            retrieve: async (id: string, ...args: unknown[]) => ({
              id,
              ...(await f.retrieve(id, ...args)),
            }),
          },
        },
      },
    },
  }),
}));
vi.mock("../../src/signup/native-signup-runtime", () => ({
  nativeSignupStartAvailable: () => process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] === "1",
  runtimeSignupStartDeps: vi.fn(),
}));
vi.mock("../../src/signup/native-signup-defer", async (original) => ({
  ...(await original<object>()),
  deferSignupStart: f.defer,
}));
vi.mock("../../src/signup/native-signup-intent-store", () => ({ teamSignupInbox: f.inbox }));
vi.mock("../../src/signup/signup-route", () => ({
  mysqlSignupRouteReaders: vi.fn(),
  resolveMembershipIdentity: f.route,
}));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: f.memberships }) }) }),
  }),
}));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: () => ({}),
  getMembershipSqlClient: vi.fn(),
}));
vi.mock("../../src/subscriptions/checkout", () => ({
  findMembershipCustomer: async () => null,
  membershipBuyerRefusal: f.refusal,
  membershipCheckoutCustomer: async () => "cus_synthetic",
  verifyHostedMembershipPrice: vi.fn(),
}));
vi.mock("../../src/subscriptions/personal-organization", () => ({
  ensurePersonalOrganization: async () => ({ organization: { id: "org" } }),
}));
vi.mock("../../src/subscriptions/volume-price", () => ({
  resolveProPrice: async () => ({
    stripePrice: { id: "price_annual" },
    merchantProduct: { merchantAccountId: "merchant" },
  }),
}));
vi.mock("../../src/subscriptions/pilot", () => ({
  strictBilling: async () => "none",
  membershipPortalConfiguration: vi.fn(),
}));
// Settling an old individual reservation is proven on the real writer in
// team-checkout.mysql.test.ts; here only its answer matters.
vi.mock("../../src/subscriptions/individual-settle", () => ({
  settleIndividualReservation: f.settle,
}));
vi.mock("../../src/subscriptions/team-attempt-store", () => ({
  reservePaymentAttempt: f.reserve,
  advancePaymentAttempt: f.advance,
  repeatedTeamClick: f.repeated,
}));
vi.mock("../../src/subscriptions/builder-payments", async (original) => ({
  ...(await original<object>()),
  builderTeamCheckout: f.open,
  expireBuilderTeamCheckout: f.expire,
}));
vi.mock("../../src/app/thanks/subscription/membership-status-refresh", () => ({
  MembershipStatusRefresh: () => null,
}));

const origin = "https://egghead-web.vercel.app";
const owner = { id: "owner", email: "owner@example.test" };
const choice = { interval: "annual", quantity: 5 } as const;
const prices = [
  ["annual", "year", 1, 150],
  ["quarterly", "month", 3, 70],
  ["monthly", "month", 1, 25],
].map(([plan, interval, intervalCount, amount]) => ({
  id: "egghead-pro-" + plan,
  productId: "egghead-pro",
  status: 1,
  unitAmount: amount,
  fields: {
    offer: { offered: true },
    stripe: {
      active: true,
      supported: false,
      type: "recurring",
      currency: "usd",
      unitAmountMinor: null,
      recurring: { interval, intervalCount },
    },
  },
}));
function quote() {
  const result = currentTeamQuote(choice, "US");
  if (!result) throw new Error("Missing synthetic offer");
  return result;
}
function form() {
  const review = reviewTerms(quote());
  const values = new FormData();
  for (const [key, value] of Object.entries({
    checkout: "team",
    plan: review.interval,
    quantity: String(review.quantity),
    quotedCents: String(review.totalCents),
    orderKey: review.orderKey,
  }))
    values.set(key, value);
  return values;
}
async function render(node: React.ReactNode) {
  const stream = await renderToReadableStream(node, {
    onError(error) {
      throw error;
    },
  });
  await stream.allReady;
  return (await new Response(stream).text()).replaceAll("<!-- -->", "");
}
function page(query: Record<string, string | string[]> = {}) {
  return render(<Pricing searchParams={Promise.resolve({ checkout: "team", ...query })} />);
}
function attempt(guest = false) {
  return {
    userId: guest ? null : owner.id,
    identityHmac: "synthetic",
    intentId: randomUUID(),
    attempt: 1,
    startedAt: new Date(),
    pin: pinPaymentOrder({ kind: "team", quote: quote() }, randomUUID()),
  };
}
vi.mock("../../src/subscriptions/discount-catalog", () => ({ loadDiscounts: f.discounts }));
beforeEach(() => {
  vi.resetAllMocks();
  f.discounts.mockResolvedValue([]);
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "1");
  for (const interval of ["annual", "quarterly", "monthly"])
    vi.stubEnv("EGGHEAD_PRO_" + interval.toUpperCase() + "_PRICE", "price_" + interval);
  f.headers.mockResolvedValue(new Headers({ origin, host: new URL(origin).host }));
  f.writes.mockReturnValue(true);
  f.user.mockResolvedValue(owner);
  f.team.mockResolvedValue(null);
  f.memberships.mockResolvedValue([]);
  f.subscription.mockResolvedValue(null);
  f.products.mockResolvedValue([{ id: "egghead-pro", name: "Pro", fields: {}, prices }]);
  f.route.mockResolvedValue({ kind: "existing_cb_account" });
  f.settle.mockResolvedValue("proceed");
  f.refusal.mockResolvedValue(null);
  f.reserve.mockResolvedValue({ kind: "create", attempt: attempt() });
  f.open.mockResolvedValue({
    url: "https://checkout.stripe.com/synthetic",
    observation: { status: "open" },
  });
  f.advance.mockResolvedValue("pay_open");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([undefined, "0", "true"])("keeps team GET and every POST closed for %s", async (flag) => {
  vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", flag);
  expect(await page()).toContain("Team checkout is paused");
  await Promise.all(
    [startNativeSignup, startSubscriptionCheckout, continueNativeSignupCheckout].map((action) =>
      expect(action(form())).rejects.toThrow("redirect:" + TEAM_PRICING),
    ),
  );
  expect(f.user).not.toHaveBeenCalled();
  expect(f.products).not.toHaveBeenCalled();
  expect(f.reserve).not.toHaveBeenCalled();
  expect(f.defer).not.toHaveBeenCalled();
  expect(await page({ checkout: "individual", plan: "annual" })).toContain(
    'name="quantity" value="1"',
  );
});
it.each([
  ["2", "$150.00", "$300.00", 30000],
  ["5", "$142.00", "$710.00", 71000],
  ["30", "$127.00", "$3,810.00", 381000],
  ["99", "$97.00", "$9,603.00", 960300],
  ["100", "$82.00", "$8,200.00", 820000],
] as const)(
  "reviews all %s annual seats at the final volume rate",
  async (seats, rate, total, cents) => {
    const html = await page({ plan: "annual", seats });
    expect(html).toContain(seats + " seats including yours at " + rate);
    expect(html).toContain(total + " every year");
    expect(html).toContain('name="quotedCents" value="' + cents + '"');
    expect(html.includes("Ask about invoicing")).toBe(Number(seats) >= 30);
    expect(html).not.toContain("price_annual");
  },
);
it("defaults to two and preserves Builder's cancellation URL", async () => {
  expect(await page()).toContain("2 seats including yours");
  const html = await page({ interval: "quarterly", quantity: "30", cancelled: "1" });
  expect(html).toContain("Checkout cancelled");
  expect(html).toContain("$1,770.00 every 3 months");
  expect(html).not.toContain("checkout=classic");
  // Signed out, the same address still has the plan and the form for a new link.
  f.user.mockResolvedValue(null);
  const guest = await page({ interval: "quarterly", quantity: "30", cancelled: "1" });
  expect(guest).toContain("$1,770.00 every 3 months");
  expect(guest).toContain('id="native-signup-email"');
  // The same for a repeated click whose first one took too long.
  const again = await page({ interval: "quarterly", quantity: "30", error: "checkout-retry" });
  expect(again).toContain("Please try again in a few minutes.");
  expect(again).toContain('id="native-signup-email"');
  expect(f.open).not.toHaveBeenCalled();
});
it.each([
  [
    "cancelled",
    { cancelled: "1" },
    "Checkout cancelled.",
    " Review your team and billing interval before continuing.",
  ],
  [
    "a closed checkout",
    { expired: "1" },
    "Your previous checkout has closed.",
    " Review your team plan to continue.",
  ],
  [
    "a new quote",
    { error: "changed" },
    "Your quote has changed.",
    " Review the new total before continuing.",
  ],
])(
  "%s: the notice asks for a review only with the plan below it",
  async (_case, back, says, review) => {
    const read = async () => {
      const html = await page({ interval: "annual", quantity: "5", ...back });
      const notice = /<output[^>]*>([^<]*)<\/output>/.exec(html)?.[1];
      return { notice, plan: html.includes('name="quotedCents"') };
    };
    expect(await read()).toEqual({ notice: says + review, plan: true });
    // They got access another way meanwhile.
    f.subscription.mockResolvedValue({ id: "own" });
    expect(await read()).toEqual({ notice: says, plan: false });
    // Or nothing is on sale.
    f.subscription.mockResolvedValue(null);
    f.products.mockResolvedValue([]);
    expect(await read()).toEqual({ notice: says, plan: false });
  },
);
it("a used link: the notice asks for the email only with its form below", async () => {
  const read = async (query: object = {}) => {
    const html = await page({ interval: "annual", quantity: "5", error: "expired", ...query });
    const notice = /<output[^>]*>([^<]*)<\/output>/.exec(html)?.[1];
    return { notice, form: html.includes('id="native-signup-email"') };
  };
  const short = { notice: "This link has expired.", form: false };
  f.user.mockResolvedValue(null);
  expect(await read()).toEqual({
    notice: "This link has expired. Confirm your email again for a new link.",
    form: true,
  });
  expect(await read({ resume: "1" })).toEqual(short);
  // Nothing is on sale.
  f.products.mockResolvedValueOnce([]);
  expect(await read()).toEqual(short);
  // They signed in meanwhile.
  f.user.mockResolvedValue(owner);
  expect(await read()).toEqual(short);
  // Sign-up is off.
  f.user.mockResolvedValue(null);
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  expect(await read()).toEqual(short);
});
it.each(["", "0", "1", "101", "1.5", "5e1", "02", "-4"])(
  "refuses %s without clamping",
  async (quantity) => {
    const html = await page({ quantity });
    expect(html).toContain("whole number from 2 to 100");
    expect(html).not.toContain('name="quotedCents"');
    if (quantity === "101") expect(html).toContain("Ask about invoicing");
    const invalid = form();
    invalid.set("quantity", quantity);
    await expect(startSubscriptionCheckout(invalid)).rejects.toThrow("error=invalid-seats");
    expect(f.reserve).not.toHaveBeenCalled();
  },
);
it("rejects duplicate hints, injected discounts, changed terms and wrong origins", async () => {
  await Promise.all(
    [{ seats: "5", quantity: "5" }, { quantity: ["5", "5"] }, { plan: "weekly" }].map(
      async (query) => {
        expect(await page(query)).not.toContain('name="quotedCents"');
      },
    ),
  );
  await Promise.all(
    (
      [
        ["quantity", "5"],
        ["promo", "sale"],
        ["seats", "5"],
      ] as const
    ).map(async ([name, value]) => {
      const fields = form();
      fields.append(name, value);
      await expect(startSubscriptionCheckout(fields)).rejects.toThrow("error=invalid-seats");
    }),
  );
  const fields = form();
  fields.set("quotedCents", "1");
  await expect(startSubscriptionCheckout(fields)).rejects.toThrow("error=changed");
  const stale = form();
  vi.stubEnv("EGGHEAD_PRO_ANNUAL_PRICE", "price_replaced");
  await expect(startSubscriptionCheckout(stale)).rejects.toThrow("error=changed");
  f.headers.mockResolvedValue(
    new Headers({ origin: "https://wrong.invalid", host: new URL(origin).host }),
  );
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("/checkout/support");
  expect(f.reserve).not.toHaveBeenCalled();
});
const plainPage = (query: Record<string, string> = {}) =>
  render(<Pricing searchParams={Promise.resolve(query)} />);
/** Where the page's link to the other kind of plan leads, followed as a buyer would. */
function otherPlans(html: string) {
  const picker = html.match(/<nav aria-label="Membership type"[^>]*>(.*?)<\/nav>/)?.[1];
  const link = picker?.match(/<a [^>]*href="([^"]+)"/)?.[1];
  if (!link) throw new Error("No link to the other plans");
  const url = new URL(link.replaceAll("&amp;", "&"), origin);
  expect(url.origin + url.pathname).toBe(new URL("/pricing", origin).href);
  return render(<Pricing searchParams={Promise.resolve(Object.fromEntries(url.searchParams))} />);
}
const memberForm = 'name="priceId" value="egghead-pro-';
describe("plain pricing", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
    vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
    f.discounts.mockResolvedValue([
      {
        selection: "ppp",
        interval: "annual",
        coupon: "regional",
        amount: { percentOff: 75 },
        duration: { kind: "forever" },
        expiresAt: null,
      },
    ]);
    f.headers.mockResolvedValue(new Headers({ "x-vercel-ip-country": "IN" }));
    f.user.mockResolvedValue(null);
  });

  it("shows a visitor the plans, the price and the email field, and the way to team plans", async () => {
    const html = await plainPage();
    for (const plan of ["annual", "quarterly", "monthly"])
      expect(html).toContain(`value="egghead-pro-${plan}"`);
    expect(html).toContain("$150");
    expect(html).toContain('id="native-signup-email"');
    expect(html).toContain(`href="${TEAM_PRICING}">My team</a>`);
    expect(html).toMatch(/aria-current="page"[^>]*>Just me<\/span>/);
  });

  it.each([
    ["nothing else", {}, 'id="native-signup-email"', memberForm + 'annual"'],
    ["a plan", { plan: "monthly" }, 'aria-label="$25 total', memberForm + 'monthly"'],
    [
      "a lesson to go back to",
      { returnTo: "/lessons/intro~123" },
      // The email form sends it once the address is being confirmed (regional-signup.test.tsx).
      'href="/login?callbackUrl=%2Fpricing%3Fcheckout%3Dindividual%26plan%3Dannual%26returnTo%3D%252Flessons%252Fintro~123"',
      'name="returnTo" value="/lessons/intro~123"',
    ],
    [
      "a coupon that isn't one",
      { plan: "annual", coupon: "not-a-coupon" },
      "This discount is unavailable for this plan.",
      "This discount is unavailable for this plan.",
    ],
    [
      "the regional price",
      { plan: "annual", ppp: "1" },
      "$37.50 due today",
      'name="quotedCents" value="3750"',
    ],
    [
      "a cancelled checkout",
      { cancelled: "1" },
      "Back to pricing</a>",
      "Checkout cancelled. Choose a billing option to try again.",
    ],
    [
      "an error",
      { error: "checkout-pending" },
      "in a few minutes, or start again from pricing.",
      "Try again in a few minutes.",
    ],
    [
      "a checkout to go on with",
      { plan: "monthly", resume: "1" },
      "Check your membership",
      memberForm,
    ],
    [
      "a plan that isn't sold",
      { plan: "weekly" },
      "That billing option is unavailable.",
      "That billing option is unavailable.",
    ],
  ])("is the individual page, also for an old classic link: %s", async (...row) => {
    const [, query, guestSees, memberSees] = row;
    const same = async () => {
      const individual = await page({ checkout: "individual", ...query });
      // Not toBe: a difference would print both pages whole.
      expect((await plainPage(query)) === individual).toBe(true);
      expect((await plainPage({ checkout: "classic", ...query })) === individual).toBe(true);
      return individual;
    };
    expect(await same()).toContain(guestSees);
    f.user.mockResolvedValue(owner);
    expect(await same()).toContain(memberSees);
  });

  it("offers a signed-in buyer their regional price, and sends the same form", async () => {
    f.user.mockResolvedValue(owner);
    const html = await plainPage({ plan: "annual" });
    expect(html).toContain("you’re in India");
    expect(html).toContain("75% lower there");
    expect(html).toContain('name="checkout" value="individual"');
    expect(html).toContain('name="quotedCents" value="15000"');
  });

  it("tells someone with access so, and offers nothing", async () => {
    f.user.mockResolvedValue(owner);
    f.subscription.mockResolvedValue({ id: "own" });
    const html = await plainPage();
    expect(html).toBe(await page({ checkout: "individual" }));
    expect(html).toContain("Your account already has access.");
    expect(html).not.toContain('aria-label="Membership type"');
  });

  it("takes someone to the team plans and back with their plan and lesson", async () => {
    const query = { plan: "monthly", returnTo: "/lessons/intro~123" };
    const team = await otherPlans(await plainPage(query));
    expect(team).toContain("Team Pro");
    expect(team).toContain("US$50.00 every month");
    expect(team).toMatch(/aria-current="page"[^>]*>My team<\/span>/);
    const back = await otherPlans(team);
    expect(back === (await plainPage(query))).toBe(true);
    expect(back).toContain('aria-label="$25 total');
    expect(back).toContain("%252Flessons%252Fintro~123");
    // Without either, it goes the same way.
    expect((await otherPlans(await otherPlans(await plainPage()))) === (await plainPage())).toBe(
      true,
    );
    // Not beside a notice that leaves no plan to choose.
    expect(await page({ error: "checkout-pending" })).not.toContain('aria-label="Membership type"');
  });

  it("offers team plans to a signed-in buyer, but not to someone who has a team", async () => {
    f.user.mockResolvedValue(owner);
    expect(await otherPlans(await plainPage())).toContain("Team Pro");
    f.team.mockResolvedValue({ id: "team" });
    const html = await plainPage();
    expect(html).toContain(memberForm + 'annual"');
    expect(html).not.toContain('aria-label="Membership type"');
    expect(await page()).toContain("Manage team seats");
  });

  it("sends a buyer who comes back from paying to their confirmation", async () => {
    const query = { session_id: "cs_test_synthetic", returnTo: "/lessons/intro~123" };
    const thrown: unknown[] = [];
    const stream = await renderToReadableStream(<Pricing searchParams={Promise.resolve(query)} />, {
      onError: (error) => void thrown.push(error),
    });
    await stream.allReady;
    expect(thrown).toEqual([
      new Error(
        "redirect:/thanks/subscription?session_id=cs_test_synthetic&returnTo=%2Flessons%2Fintro~123",
      ),
    ]);
  });

  it("stays as it was while teams are closed", async () => {
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", undefined);
    const guest = await plainPage();
    expect(guest).toContain("$150");
    expect(guest).toContain('id="native-signup-email"');
    expect(guest).not.toContain('aria-label="Membership type"');
    // Away from egghead.io, only the full address sells.
    vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
    expect(await plainPage()).toContain("New memberships are closed.");
  });

  it("stays as it was while sales are paused", async () => {
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
    const html = await plainPage();
    expect(html).toContain("New membership sales are paused.");
    expect(html).not.toContain('aria-label="Membership type"');
    expect(f.products).not.toHaveBeenCalled();
  });
});
it("rejects a team form posted to a different host even with the configured origin", async () => {
  f.headers.mockResolvedValue(new Headers({ origin, host: "egghead.io" }));
  await Promise.all(
    [startNativeSignup, startSubscriptionCheckout, continueNativeSignupCheckout].map((action) =>
      expect(action(form())).rejects.toThrow("/checkout/support"),
    ),
  );
  expect(f.user).not.toHaveBeenCalled();
  expect(f.reserve).not.toHaveBeenCalled();
  expect(f.defer).not.toHaveBeenCalled();
});
it("carries the selection through lost login and signed-in resume", async () => {
  f.user.mockResolvedValue(null);
  await expect(startSubscriptionCheckout(form())).rejects.toThrow(teamSignIn(choice));
  f.user.mockResolvedValue(owner);
  expect(membershipLogin(teamPricing(choice) + "&resume=1")).toEqual({ signup: null });
  const query = Object.fromEntries(new URL(teamPricing(choice) + "&resume=1", origin).searchParams);
  expect(await page(query)).toContain('name="quantity" value="5"');
  await expect(startSubscriptionCheckout(form())).rejects.toThrow(
    "redirect:https://checkout.stripe.com/synthetic",
  );
  expect(f.reserve.mock.calls[0]?.[1]).toMatchObject({
    buyer: { kind: "signed", userId: owner.id, organizationId: "org" },
    order: { kind: "team", quote: quote() },
  });
  expect(f.open.mock.calls[0]?.[0]).toMatchObject({
    buyer: { userId: owner.id, customerId: "cus_synthetic" },
  });
  expect(f.advance).toHaveBeenCalledOnce();
});
const supportLine = (cause: string) =>
  `[egghead-subscriptions] warning=checkout-refused {"reason":"contact-support","cause":"${cause}"}`;
/** The `checkout-refused` lines logged from here on. */
function refusals() {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  warn.mockClear();
  return () =>
    warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("refused"));
}
it("settles an old individual checkout before reserving a signed-in team", async () => {
  f.settle.mockResolvedValue("pending");
  const pending = teamPricing(choice) + "&error=checkout-pending";
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("redirect:" + pending);
  expect(f.settle.mock.calls[0]?.[1]).toEqual({
    kind: "signed",
    userId: owner.id,
    organizationId: "org",
  });
  // The individual flow's own words. As for any pending checkout, no form is offered.
  const html = await page(Object.fromEntries(new URL(pending, origin).searchParams));
  expect(html).toContain(
    "Another checkout is still open or being processed. Try again in a few minutes.",
  );
  expect(html).not.toContain("Subscribe for");
  // Only a member is sent here. If they lost their session since, a new email link isn't the way.
  f.user.mockResolvedValueOnce(null);
  const signedOut = await page(Object.fromEntries(new URL(pending, origin).searchParams));
  expect(signedOut).toContain('href="/profile"');
  expect(signedOut).not.toContain("Back to pricing");
  f.settle.mockResolvedValue("support");
  const refused = refusals();
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("/checkout/support");
  expect(refused()).toEqual([supportLine("team-earlier-checkout")]);
  expect(f.reserve).not.toHaveBeenCalled();
});
it("sends someone the old site bills to their membership, not to a second plan", async () => {
  f.refusal.mockResolvedValue({ status: "refused", reason: "billing-elsewhere" });
  const elsewhere = teamPricing(choice) + "&error=billing-elsewhere";
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("redirect:" + elsewhere);
  const html = await page(Object.fromEntries(new URL(elsewhere, origin).searchParams));
  expect(html).toContain("You may already have an egghead subscription.");
  expect(html).toContain('href="/profile"');
  expect(html).toContain('href="/checkout/support"');
  expect(html).not.toContain("Subscribe for");
  expect(f.reserve).not.toHaveBeenCalled();
});
it("lets a team buyer try again when their old plans can't be read", async () => {
  f.refusal.mockResolvedValue({ status: "refused", reason: "checkout-retry" });
  const retry = teamPricing(choice) + "&error=checkout-retry";
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("redirect:" + retry);
  const html = await page(Object.fromEntries(new URL(retry, origin).searchParams));
  expect(html).toContain("Please try again in a few minutes.");
  expect(html).not.toContain("already have");
  expect(html).toContain("Subscribe for");
  expect(f.reserve).not.toHaveBeenCalled();
});
it("keeps every other refused team buyer with Support", async () => {
  f.refusal.mockResolvedValue({ status: "refused", reason: "already-covered" });
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("redirect:/checkout/support");
  expect(f.reserve).not.toHaveBeenCalled();
});
it("does not expose a hosted URL when the lock is lost or billing is ambiguous", async () => {
  f.advance.mockResolvedValue(null);
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("/checkout/support");
  f.reserve.mockResolvedValue({ kind: "blocked" });
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("/checkout/support");
  expect(f.open).toHaveBeenCalledOnce();
  expect(await page({ error: "checkout-pending" })).not.toContain("Subscribe for");
});
it("resumes only the recorded session and waits for expiry before a replacement", async () => {
  const prior = { attempt: attempt(), sessionId: "cs_synthetic" };
  f.retrieve.mockResolvedValue({ id: prior.sessionId, customer: "cus_synthetic", status: "open" });
  f.reserve.mockResolvedValue({ kind: "inspect", ...prior });
  await expect(startSubscriptionCheckout(form())).rejects.toThrow(
    "redirect:https://checkout.stripe.com/synthetic",
  );
  expect(f.open.mock.calls[0]?.[0]).toMatchObject(prior);
  f.reserve.mockResolvedValue({ kind: "expire", ...prior });
  f.expire.mockResolvedValue("complete");
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("/checkout/support");
  expect(f.expire.mock.calls[0]?.[0]).toMatchObject({
    action: "expire-team-checkout",
    sessionId: prior.sessionId,
  });
  f.expire.mockResolvedValue("expired");
  f.advance.mockResolvedValue("pay_expired");
  await expect(startSubscriptionCheckout(form())).rejects.toThrow(
    teamPricing(choice) + "&expired=1",
  );
  expect(f.open).toHaveBeenCalledOnce();
});
it.each(["guest", "signed-in"])(
  "sends a %s buyer who has already paid to Support when the old checkout can't be closed",
  async (buyer) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const guest = buyer === "guest";
    const old = { attempt: attempt(guest), sessionId: "cs_synthetic" };
    f.retrieve.mockResolvedValue({ customer: "cus_synthetic", status: "complete" });
    f.reserve.mockResolvedValue({ kind: "inspect", ...old });
    f.expire.mockRejectedValue(new Error("No answer about owner@example.test"));
    const fields = form();
    if (guest) {
      f.user.mockResolvedValue(null);
      f.route.mockResolvedValue({ kind: "cb_new" });
      f.inbox.mockResolvedValue(owner.email);
      fields.set("t", "synthetic");
    }
    await expect(
      (guest ? continueNativeSignupCheckout : startSubscriptionCheckout)(fields),
    ).rejects.toThrow(new Error("redirect:/checkout/support"));
    expect(f.expire.mock.calls[0]?.[0]).toMatchObject({
      action: guest ? "expire-team-signup-checkout" : "expire-team-checkout",
      sessionId: old.sessionId,
    });
    expect(f.open).not.toHaveBeenCalled();
    // Nothing about the buyer or the cause.
    expect(errors.mock.calls).toEqual([["Team checkout needs review"]]);
    errors.mockRestore();
    expect(await render(<CheckoutSupport />)).toContain('href="mailto:support@egghead.io"');
  },
);
it("refuses a guest team checkout in a signed-in account before reading the guest inbox", async () => {
  const guest = form();
  guest.set("t", "synthetic");
  await expect(continueNativeSignupCheckout(guest)).rejects.toThrow(
    "redirect:" + teamPricing(choice),
  );
  expect(f.user).toHaveBeenCalledOnce();
  expect(f.inbox).not.toHaveBeenCalled();
  expect(f.reserve).not.toHaveBeenCalled();
  expect(f.open).not.toHaveBeenCalled();
});
it("uses a neutral guest start, reviewed email link and locked guest inbox", async () => {
  f.user.mockResolvedValue(null);
  expect(await page({ seats: "5" })).toContain("native-signup-email");
  const fields = form();
  fields.set("email", "Guest@example.test");
  fields.set("confirmed", "1");
  fields.set("press", "one-press-of-the-button");
  await expect(startNativeSignup(fields)).rejects.toThrow("/pricing/check-email");
  expect(f.defer.mock.calls[0]?.[0]).toMatchObject({
    emailNormalized: "guest@example.test",
    press: "one-press-of-the-button",
    team: choice,
  });
  const input = {
    origin,
    emailNormalized: "guest@example.test",
    plan: choice.interval,
    team: choice,
  };
  const deps = {
    route: f.route,
    blockedReturn: async () => null,
    intentStoreReady: async () => true,
    identityHmac: async () => "synthetic",
    hasHeldPayment: async () => false,
    classicSells: () => true,
    reserveSend: async () => true,
    allowEmail: async () => true,
    emailSent: async () => {},
    giveBackEmail: async () => {},
    liftHold: async () => async () => {},
    firstRequest: async () => true,
    issueCheckoutLink: async () => ({ kind: "issued" as const, linkToken: "synthetic" }),
    existingUserId: async () => owner.id,
    issueSignInLink: async () => "synthetic",
    signInOrigin: async () => origin,
    now: () => new Date(),
  };
  const returning = await planSignupStartEmail(input, deps);
  if (returning?.kind !== "sign_in") throw new Error("Missing login");
  expect(new URL(returning.url).searchParams.get("next")).toBe(teamPricing(choice) + "&resume=1");
  f.route.mockResolvedValue({ kind: "cb_new" });
  const mail = await planSignupStartEmail(input, deps);
  if (mail?.kind !== "continue_checkout") throw new Error("Missing checkout link");
  const { searchParams, hash } = new URL(mail.url);
  const query = Object.fromEntries(searchParams);
  expect(query).toEqual({ checkout: "team", quantity: "5", plan: "annual" });
  expect(linkCodeIn(hash)).toBe("synthetic");
  // What the browser asks for with the code, and a link sent before with the code in `?t=`.
  const before = { t: "synthetic", ...query };
  const pages = [
    await render(<>{await reviewSignupLink("synthetic", query)}</>),
    await render(<SignupCheckout searchParams={Promise.resolve(before)} />),
  ];
  for (const html of pages) {
    expect(html).toContain("$710.00 every year");
    expect(html).toContain('name="t" value="synthetic"');
  }
  await expect(reviewSignupLink(null, query)).rejects.toThrow("&error=expired");
  expect(f.inbox).not.toHaveBeenCalled();
  f.inbox.mockResolvedValue(input.emailNormalized);
  f.reserve.mockResolvedValue({ kind: "create", attempt: attempt(true) });
  const guest = form();
  guest.set("t", "synthetic");
  await expect(continueNativeSignupCheckout(guest)).rejects.toThrow(
    "redirect:https://checkout.stripe.com/synthetic",
  );
  expect(f.reserve.mock.calls[0]?.[1]).toMatchObject({
    buyer: { kind: "guest", linkToken: "synthetic" },
    email: input.emailNormalized,
  });
  expect(f.open.mock.calls[0]?.[0]).toMatchObject({ buyer: { email: input.emailNormalized } });
  f.route.mockResolvedValue({ kind: "rails", reason: "index_unavailable" });
  expect(await planSignupStartEmail(input, deps)).toEqual({
    kind: "team_support",
    url: origin + "/checkout/support",
  });
  expect(await planSignupStartEmail(input, { ...deps, hasHeldPayment: async () => true })).toEqual({
    kind: "payment_received",
  });
});
it("uses a fixed welcome destination and keeps guest thanks anonymous during a pause", async () => {
  vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", undefined);
  const send = vi.fn();
  await sendNativeSignupWelcome(
    owner.id,
    {
      authEnabled: () => true,
      userEmail: async () => owner.email,
      issueSignInLink: async () => "synthetic",
      send,
      signInOrigin: async () => origin,
      from: () => owner.email,
      now: () => new Date(),
    },
    true,
  );
  expect(send.mock.calls[0]?.[0]).toMatchObject({ text: expect.stringContaining("next=%2Fteam") });
  expect(new URL(welcomeSignInUrl(origin, "synthetic")).searchParams.get("next")).toBe("/");
  const html = await render(
    <GuestThanks searchParams={Promise.resolve({ session_id: "cs_test_synthetic" })} />,
  );
  expect(html).toContain("Support reference");
  expect(html).not.toContain("cs_test_synthetic");
  expect(f.user).not.toHaveBeenCalled();
});
it("shows a zero invoice and links only to the purchased team", async () => {
  const query = Promise.resolve({ session_id: "cs_test_synthetic" });
  f.subscription.mockResolvedValue({ id: "local" });
  f.team.mockResolvedValue({
    id: "local",
    ownerId: owner.id,
    ownerHasSeat: true,
    stripeSubscriptionId: "purchased",
    totalSeats: 5,
  });
  f.seat.mockResolvedValue(true);
  f.retrieve.mockResolvedValue({
    client_reference_id: owner.id,
    metadata: { productId: "egghead-pro", userId: owner.id, egghead_team: "team-volume-v1" },
    livemode: true,
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    subscription: "purchased",
    invoice: {
      status: "paid",
      currency: "usd",
      created: 1,
      lines: { data: [] },
      total: 0,
      amount_paid: 0,
    },
  });
  const html = await render(<Thanks searchParams={query} />);
  expect(html).toContain('href="/team"');
  expect(html.match(/\$0\.00/g)).toHaveLength(2);
  f.team.mockResolvedValue({
    id: "local",
    stripeSubscriptionId: "other",
    ownerId: owner.id,
    ownerHasSeat: true,
  });
  const pending = await render(<Thanks searchParams={query} />);
  expect(pending).not.toContain('href="/team"');
  expect(pending).toContain("Support reference");
});
it("shows only the signed-in buyer's confirmed team receipt and keeps guest thanks anonymous", async () => {
  const sessionId = "cs_test_synthetic";
  const query = Promise.resolve({ session_id: sessionId, subscription_id: "selected" });
  const invoice = {
    number: "TEST-RECEIPT",
    hosted_invoice_url: "https://invoice.example.invalid/receipt",
    invoice_pdf: "https://invoice.example.invalid/pdf",
    status: "paid",
    currency: "usd",
    created: 1,
    lines: { data: [] },
    total: 100,
    amount_paid: 100,
  };
  f.subscription.mockResolvedValue({ id: "local" });
  f.team.mockResolvedValue({
    id: "local",
    ownerId: owner.id,
    ownerHasSeat: true,
    stripeSubscriptionId: "selected",
    totalSeats: 5,
  });
  f.seat.mockResolvedValue(true);
  f.retrieve.mockResolvedValue({
    client_reference_id: owner.id,
    metadata: { productId: "egghead-pro", userId: owner.id, egghead_team: "team-volume-v1" },
    livemode: true,
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    subscription: "selected",
    invoice,
  });
  const receipt = await render(<Thanks searchParams={query} />);
  const privateFields = [
    invoice.number,
    invoice.hosted_invoice_url,
    invoice.invoice_pdf,
    'href="/team"',
  ];
  for (const field of privateFields) expect(receipt).toContain(field);
  f.user.mockResolvedValue({ id: "second-owner" });
  f.team.mockResolvedValue(null);
  f.subscription.mockResolvedValue(null);
  f.seat.mockClear();
  const pending = await render(<Thanks searchParams={query} />);
  expect(f.subscription).toHaveBeenLastCalledWith("second-owner");
  expect(f.team).toHaveBeenLastCalledWith("second-owner");
  expect(f.seat).not.toHaveBeenCalled();
  f.retrieve.mockClear();
  const guest = await render(<GuestThanks searchParams={query} />);
  expect(f.retrieve).not.toHaveBeenCalled();
  for (const field of [...privateFields, sessionId, "selected"]) {
    expect(pending).not.toContain(field);
    expect(guest).not.toContain(field);
  }
});

it("drops raw marketing parameters and keeps legacy team hints", () => {
  expect(legacyPricingDestination("/egghead-for-teams", new URLSearchParams("token=ignored"))).toBe(
    TEAM_PRICING,
  );
  expect(
    legacyPricingDestination(
      "/pricing/email",
      new URLSearchParams("quantity=30&priceId=egghead-pro-monthly&coupon=discard"),
    ),
  ).toBe(TEAM_PRICING + "&plan=monthly&quantity=30");
  expect(legacyPricingDestination("/pricing/email", new URLSearchParams("quantity=1"))).toBe(
    "/pricing?checkout=individual",
  );
  expect(legacyPricingDestination("/team-invite/abc", new URLSearchParams())).toBeNull();
});

it("the team flag cannot open a checkout before the team writer is available", async () => {
  f.writes.mockReturnValue(false);
  expect(await page()).toContain("Team checkout is paused");
  await expect(startNativeSignup(form())).rejects.toThrow(TEAM_PRICING);
  expect(f.user).not.toHaveBeenCalled();
  expect(f.defer).not.toHaveBeenCalled();
});

it("a log line that fails doesn't change a refusal", async () => {
  f.reserve.mockResolvedValue({ kind: "blocked" });
  const failing = vi.spyOn(console, "warn").mockImplementation(() => {
    throw new Error("log failed");
  });
  // Not through the form: that sends any error to Support too.
  const order = { buyer: { user: owner }, quote: quote(), requestOrigin: origin };
  expect(await openTeamCheckout(order)).toBe("/checkout/support");
  expect(failing).toHaveBeenCalledExactlyOnceWith(supportLine("team-attempt-blocked"));
  failing.mockRestore();
});
it("gives an owner management instead of a second team, even without a seat", async () => {
  f.team.mockResolvedValue({ id: "owned", ownerHasSeat: false });
  const html = await page();
  expect(html).not.toContain("Active");
  expect(html).not.toContain("already has access");
  expect(html).toContain('href="/team"');
  expect(html).not.toContain('name="quotedCents"');
  const refused = refusals();
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("/checkout/support");
  expect(refused()).toEqual([supportLine("team-owner")]);
  expect(f.reserve).not.toHaveBeenCalled();
});

it.each([
  ["manages a team", [{ fields: { hasAccountOwnerRole: true } }]],
  ["belongs to too many accounts to check", Array.from({ length: 101 }, () => ({ fields: null }))],
])("sends someone who %s to Support instead of a second team", async (_, rows) => {
  f.memberships.mockResolvedValue(rows);
  const refused = refusals();
  await expect(startSubscriptionCheckout(form())).rejects.toThrow("/checkout/support");
  expect(refused()).toEqual([supportLine("team-owner")]);
  expect(f.reserve).not.toHaveBeenCalled();
});

it("does not turn an expired guest link into an individual or an unverified sale", async () => {
  f.user.mockResolvedValue(null);
  const fields = form();
  fields.set("t", "expired");
  f.inbox.mockResolvedValue(null);
  await expect(continueNativeSignupCheckout(fields)).rejects.toThrow(
    teamPricing(choice) + "&error=expired",
  );
  // Asked once whether the same click had just spent it. It hadn't.
  expect(f.repeated).toHaveBeenCalledOnce();
  expect(f.reserve).not.toHaveBeenCalled();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  await expect(continueNativeSignupCheckout(fields)).rejects.toThrow(teamSignIn(choice));
  expect(f.inbox).toHaveBeenCalledOnce();
});

it("allows only the identity-scoped writer update for Builder's session expiry", async () => {
  const { drizzle } = await import("drizzle-orm/mysql2");
  const { eq } = await import("drizzle-orm");
  const { nativeSignupIntents } = await import("../../src/db/native-signup-intents");
  const { allowedMembershipStatement } = await import("../../src/subscriptions/writer-statements");
  const db = drizzle.mock({ mode: "default" });
  const now = new Date();
  const update = db.update(nativeSignupIntents).set({
    email: null,
    state: "pay_open",
    sessionId: "synthetic",
    sessionExpiresAt: now,
    expiresAt: now,
    updatedAt: now,
  });
  expect(allowedMembershipStatement(update.toSQL().sql)).toBe(false);
  expect(
    allowedMembershipStatement(
      update.where(eq(nativeSignupIntents.identityHmac, "synthetic")).toSQL().sql,
    ),
  ).toBe(true);
});
