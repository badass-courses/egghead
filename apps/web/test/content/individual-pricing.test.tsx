import { contentReturnPath } from "@egghead/core/content-return";
import CheckEmailPage from "../../src/app/pricing/check-email/page";
import { LinkFrom } from "../../src/app/signin/link/link-behind-hash";
import SignInLinkPage from "../../src/app/signin/link/page";
import { NoLink } from "../../src/app/signin/link/sign-in-button";
import { continueNativeSignupCheckout } from "../../src/app/signup/checkout/actions";
import SignupCheckoutPage from "../../src/app/signup/checkout/page";
import { reviewSignupLink } from "../../src/app/signup/checkout/review-action";
import { signInLinkNext } from "../../src/signup/signin-link";
import {
  decideCheckoutReservation,
  readCheckoutReservation,
} from "../../src/subscriptions/checkout-reservation";
import { mapInOrder } from "../../src/subscriptions/grants/in-order";
import { invalidReturns, unsafeCallbacks } from "./invalid-returns";
import { offers as discountedOffers } from "../../../../scripts/discounted-pro-offers";
import * as React from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  individualPricing,
  individualSignIn,
  membershipLogin,
} from "../../src/subscriptions/individual-pricing";
import { safeCallbackPath } from "../../src/server/auth-callback-path";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  coverage: vi.fn(),
  billing: vi.fn(),
  teammate: vi.fn(),
  types: vi.fn(),
  sources: vi.fn(),
  importedSeat: vi.fn(),
  products: vi.fn(),
  start: vi.fn(),
  ready: vi.fn(),
  production: vi.fn(),
  headers: vi.fn(),
  writes: vi.fn(),
  current: vi.fn(),
  owned: vi.fn(),
}));
const discountRows = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock("../../src/subscriptions/discount-catalog", () => ({
  loadDiscounts: async () => discountRows.current,
}));
vi.mock("next/headers", () => ({
  headers: mocks.headers,
}));
/** Whether the last redirect adds to the browser's history or replaces the page. */
const redirected = vi.hoisted(() => ({ how: undefined as string | undefined }));
vi.mock("next/navigation", () => ({
  redirect: (path: string, how?: string) => {
    redirected.how = how;
    throw new Error("redirect:" + path);
  },
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: mocks.user,
  getCurrentUserFromRequest: async () => ({ user: await mocks.user() }),
}));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => true,
  isGithubAuthConfigured: () => false,
}));
vi.mock("../../src/server/auth", () => ({ signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("../../src/server/self-service-sign-in", () => ({ signInEmailAction: vi.fn() }));
vi.mock("../../src/coursebuilder/auth-capability", () => ({ isAuthEnabled: () => true }));
vi.mock("../../src/subscriptions/configuration", () => ({
  subscriptionCheckoutReady: mocks.ready,
}));
vi.mock("../../src/subscriptions/request-checkout", () => ({
  subscriptionCheckoutAtRequest: mocks.ready,
}));
vi.mock("../../src/subscriptions/checkout", () => ({ createMembershipCheckout: mocks.start }));
vi.mock("../../src/subscriptions/production", () => ({
  productionWriterRequested: mocks.production,
}));
vi.mock("../../src/subscriptions/write-policy", () => ({ membershipWritesAllowed: mocks.writes }));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: mocks.current,
  hasLibraryAccess: mocks.coverage,
}));
vi.mock("../../src/access/evaluate", () => ({
  evaluateContentAccessForUser: async () => ({
    granted: await mocks.coverage(),
    entitlementTypes: mocks.types() ?? [],
    sourceTypes: mocks.sources() ?? [],
    importedTeamSeat: mocks.importedSeat(),
  }),
}));
vi.mock("../../src/app/profile/actions", () => ({ manageMembership: vi.fn() }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamMembershipForUser: mocks.teammate,
  getOwnedTeamSubscription: mocks.owned,
}));
vi.mock("../../src/subscriptions/billing", () => ({
  getMemberBilling: mocks.billing,
  membershipIntervalLabel: (interval: string) => interval,
}));
// The real form, and what the pricing page gave it.
const forms = vi.hoisted(() => new Array<{ readonly returnTo?: string | null }>());
vi.mock("../../src/app/pricing/native-signup-form", async (importOriginal) => {
  const { NativeSignupForm } =
    await importOriginal<typeof import("../../src/app/pricing/native-signup-form")>();
  return {
    NativeSignupForm: (props: Parameters<typeof NativeSignupForm>[0]) => {
      forms.push(props);
      return NativeSignupForm(props);
    },
  };
});
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: mocks.products,
  membershipPrices: (product: { prices: unknown[] }) => product.prices,
}));
import LoginPage from "../../src/app/login/page";
import PricingPage from "../../src/app/pricing/page";
import { startSubscriptionCheckout } from "../../src/app/pricing/actions";

const offers = [
  { plan: "annual", interval: "year", intervalCount: 1, amount: 150 },
  { plan: "quarterly", interval: "month", intervalCount: 3, amount: 70 },
  { plan: "monthly", interval: "month", intervalCount: 1, amount: 25 },
] as const;
const product = {
  id: "egghead-pro",
  name: "Pro",
  fields: {},
  price: { id: "egghead-pro-annual" },
  prices: offers.map(({ plan, interval, intervalCount, amount }) => ({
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
  })),
};
async function page(query: Record<string, string | string[]>) {
  const stream = await renderToReadableStream(
    <PricingPage searchParams={Promise.resolve(query)} />,
  );
  await stream.allReady;
  return new Response(stream).text();
}
async function login(callbackUrl: string | string[]) {
  const stream = await renderToReadableStream(
    <LoginPage searchParams={Promise.resolve({ callbackUrl })} />,
  );
  await stream.allReady;
  return new Response(stream).text();
}
/** Where each link on the sign-in page leads, and what it says. */
async function loginLinks(callbackUrl: string | string[]) {
  const links = (await login(callbackUrl)).matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)</g);
  return Array.from(links, (link) => link.slice(1));
}
/** The one link for someone signed in without access whose callback leads nowhere. */
const accountLink = ["/profile", "View your account and billing"];
function form(plan: string, amount: number) {
  const values = new FormData();
  values.set("checkout", "individual");
  values.set("productId", "egghead-pro");
  values.set("priceId", "egghead-pro-" + plan);
  values.set("quantity", "1");
  values.set("quotedCents", String(amount * 100));
  return values;
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  mocks.user.mockResolvedValue(null);
  mocks.coverage.mockResolvedValue(false);
  mocks.teammate.mockResolvedValue(null);
  mocks.billing.mockResolvedValue(null);
  mocks.writes.mockReturnValue(true);
  mocks.current.mockResolvedValue(null);
  mocks.owned.mockResolvedValue(null);
  mocks.products.mockResolvedValue([product]);
  mocks.ready.mockReturnValue(true);
  mocks.production.mockReturnValue(true);
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead-web.vercel.app");
  mocks.headers.mockResolvedValue(
    new Headers({ host: "egghead-web.vercel.app", origin: "https://egghead-web.vercel.app" }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["egghead.io", "evil.example"])(
  "refuses Host %s before starting a Stripe checkout even with a valid pilot Origin",
  async (host) => {
    mocks.headers.mockResolvedValue(
      new Headers({ host, origin: "https://egghead-web.vercel.app" }),
    );
    mocks.user.mockResolvedValue({ id: "member", email: "test@example.invalid" });
    mocks.start.mockResolvedValue({
      status: "ready",
      url: "https://checkout.stripe.com/synthetic",
    });
    await expect(startSubscriptionCheckout(form("monthly", 25))).rejects.toThrow(
      "redirect:/pricing?checkout=individual",
    );
    expect(mocks.start).not.toHaveBeenCalled();
  },
);

it.each(offers)(
  "preserves $plan through sign-in, selection, expired auth and a refused checkout",
  async ({ plan, amount }) => {
    const offer = { checkout: "individual", plan };
    const anon = await page(offer);
    const signIn = individualSignIn(plan);
    expect(anon).toContain('href="' + signIn + '"');
    expect(anon).not.toContain('name="quotedCents"');
    expect(anon).toContain("https://egghead.io/pricing?checkout=classic&amp;plan=" + plan);
    const callback = safeCallbackPath(
      new URL(signIn, "https://egghead-web.vercel.app").searchParams.get("callbackUrl"),
    );
    expect(callback).toBe("/pricing?checkout=individual&plan=" + plan);
    expect(membershipLogin(callback)?.signup).toBe(
      "https://egghead.io/pricing?checkout=classic&plan=" + plan,
    );
    const fields = form(plan, amount);
    const resume = individualSignIn(plan, "resume");
    await expect(startSubscriptionCheckout(fields)).rejects.toThrow("redirect:" + resume);
    const resumeCallback = safeCallbackPath(
      new URL(resume, "https://egghead-web.vercel.app").searchParams.get("callbackUrl"),
    );
    expect(resumeCallback).toBe(callback + "&resume=1");
    expect(membershipLogin(resumeCallback)).toEqual({ signup: null });
    expect(mocks.start).not.toHaveBeenCalled();
    mocks.user.mockResolvedValue({ id: "member", email: "test@example.invalid" });
    const signed = await page(
      Object.fromEntries(new URL(resumeCallback, "https://egghead-web.vercel.app").searchParams),
    );
    expect(signed).toContain('name="priceId" value="egghead-pro-' + plan + '"');
    expect(signed).toContain('name="quantity" value="1"');
    expect(signed).toContain('name="quotedCents" value="' + amount * 100 + '"');
    expect(signed).not.toContain('id="subscription-seats"');
    expect(signed).not.toContain("checkout=classic");
    mocks.start.mockResolvedValue({ status: "refused", reason: "checkout-pending" });
    await expect(startSubscriptionCheckout(fields)).rejects.toThrow(
      "redirect:" + individualPricing(plan) + "&error=checkout-pending",
    );
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({
        priceId: "egghead-pro-" + plan,
        quantity: 1,
        quotedCents: String(amount * 100),
      }),
    );
  },
);

it("asks a buyer whose create came too late for Stripe to try again in a few minutes", async () => {
  mocks.user.mockResolvedValue({ id: "member" });
  const html = await page({ checkout: "individual", plan: "monthly", error: "checkout-retry" });
  expect(html).toContain("Please try again in a few minutes.");
});

it.each(["checkout", "checkout-pending", "checkout-retry", "invalid-product"])(
  "does not suggest a second payment path after %s",
  async (error) => {
    mocks.user.mockResolvedValue({ id: "member" });
    const html = await page({ checkout: "individual", plan: "monthly", error });
    expect(html).not.toContain("checkout=classic");
    expect(html).toContain("/checkout/support");
  },
);
it("keeps a canceled session on its existing payment path", async () => {
  expect(await page({ checkout: "individual", cancelled: "1" })).not.toContain("checkout=classic");
});
it.each([null, { id: "member" }])(
  "keeps a possible prior charge away from both checkouts for %j",
  async (user) => {
    mocks.user.mockResolvedValue(user);
    const html = await page({
      checkout: "individual",
      plan: "quarterly",
      error: "billing-elsewhere",
    });
    // Signed out, the membership check is a sign-in (PR 230 follow-up).
    expect(html).toContain(user ? 'href="/profile"' : 'href="/login?callbackUrl=%2Fprofile"');
    expect(html).toContain('href="/checkout/support"');
    expect(html).not.toContain("checkout=classic");
    expect(html).not.toContain('name="priceId"');
    expect(html).not.toContain("Sign in to subscribe");
  },
);
it("tells a signed-out buyer refused for billing elsewhere to sign in first", async () => {
  mocks.user.mockResolvedValue(null);
  const html = await page({ checkout: "individual", plan: "monthly", error: "billing-elsewhere" });
  expect(html).toContain("If you already have an egghead account, sign in first.");
  expect(html).toContain(">Sign in to check your membership</a>");
  expect(html).toContain('href="/login?callbackUrl=%2Fprofile"');
  expect(html).not.toContain(">Check your membership</a>");
  expect(html).toContain('href="/checkout/support"');
});
it("a signed-in buyer refused for billing elsewhere keeps the membership link", async () => {
  mocks.user.mockResolvedValue({ id: "member" });
  const html = await page({ checkout: "individual", plan: "monthly", error: "billing-elsewhere" });
  expect(html).toContain(">Check your membership</a>");
  expect(html).not.toContain("sign in first");
  expect(html).not.toContain("Sign in to check your membership");
});
it.each([
  { resume: "1" },
  { error: "checkout-pending" },
  { error: "checkout" },
  { cancelled: "1" },
  { error: "" },
])(
  "a lost session after an attempt cannot re-enter the signup path via login %j",
  async (query) => {
    const html = await page({ checkout: "individual", plan: "monthly", ...query });
    expect(html).toContain('href="/profile"');
    expect(html).not.toContain("checkout=classic");
    expect(html).not.toContain("callbackUrl=");
  },
);
it.each([
  { cancelled: "1" },
  { error: "checkout-pending" },
  { error: "checkout-retry" },
  { error: "checkout" },
])(
  "a guest whose link is spent finds the way to a new one, and a member doesn't need it (%j)",
  async (query) => {
    apex();
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
    const offer = { checkout: "individual", plan: "quarterly" };
    const back = '<a class="underline" href="/pricing?checkout=individual&amp;plan=quarterly">';
    const html = await page({ ...offer, ...query });
    expect(html).toContain(back + "Back to pricing</a>");
    // Still no second payment from here.
    expect(html).toContain('href="/checkout/support"');
    expect(html).not.toContain('id="native-signup-email"');
    expect(html).not.toContain('name="priceId"');
    // There they can ask for a link.
    expect(await page(offer)).toContain('id="native-signup-email"');
    mocks.user.mockResolvedValue({ id: "member" });
    expect(await page({ ...offer, ...query })).not.toContain("Back to pricing");
    // Without the form there, the link would lead nowhere new.
    mocks.user.mockResolvedValue(null);
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
    expect(await page({ ...offer, ...query })).not.toContain("Back to pricing");
  },
);
it.each([
  { error: "billing-elsewhere" },
  { error: ["billing-elsewhere", "checkout"] },
  { resume: "1" },
])(
  "no way to a new link where they may have paid already, or have an account (%j)",
  async (query) => {
    apex();
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
    const html = await page({ checkout: "individual", plan: "quarterly", ...query });
    expect(html).toContain(
      "error" in query ? 'href="/login?callbackUrl=%2Fprofile"' : 'href="/profile"',
    );
    expect(html).not.toContain("Back to pricing");
  },
);
const LESSON = "/lessons/intro~123";
/** Where the page sends somebody who presses the button in a tab from before. */
async function pressed(fields: FormData) {
  mocks.start.mockResolvedValue({ status: "refused", reason: "existing" });
  const sent = await startSubscriptionCheckout(fields).then(
    () => "",
    (error: unknown) => (error instanceof Error ? error.message : ""),
  );
  expect(sent).toMatch(/^redirect:\/pricing/);
  const url = new URL(sent.slice("redirect:".length), "https://egghead-web.vercel.app");
  return { url, html: await page(Object.fromEntries(url.searchParams)) };
}
describe("current membership on pricing", () => {
  const plan = {
    running: true,
    billingInterval: "Yearly",
    cost: "$150.00",
    lastPayment: { amount: "$95.00", paidAt: new Date("2025-12-31T23:30:00Z") },
    renewsAt: new Date("2026-12-31T23:30:00Z"),
  };
  beforeEach(() => {
    mocks.user.mockResolvedValue({ id: "member" });
    mocks.coverage.mockResolvedValue(true);
  });
  it("shows the actual payment, its date, and the next renewal to the payer", async () => {
    apex();
    mocks.billing.mockResolvedValue(plan);
    const html = await page({ checkout: "individual", returnTo: LESSON });
    expect(mocks.billing).toHaveBeenCalledWith("member", { includeLastPayment: true });
    for (const text of [
      "Yearly",
      "$95.00",
      "Dec 31, 2025",
      "Next renewal",
      "Dec 31, 2026",
      "Manage membership",
      "View payment history in Stripe",
      LESSON,
    ])
      expect(html).toContain(text);
    expect(html).not.toContain("$150.00");
    expect(html).not.toContain('name="priceId"');
  });
  it("does not promise invoice history on the pilot portal", async () => {
    mocks.billing.mockResolvedValue(plan);
    const html = await page({ checkout: "individual" });
    expect(html).toContain("Manage membership");
    expect(html).not.toContain("View payment history");
  });
  it.each(["rails_gift", "rails_managed_subscription", "rails_account_subscription"])(
    "identifies the source of %s access",
    async (source) => {
      mocks.sources.mockReturnValue([source]);
      mocks.importedSeat.mockReturnValue(source === "rails_account_subscription");
      const html = await page({ checkout: "individual" });
      expect(html).toContain(
        source === "rails_gift" ? "Gift membership" : "Your team owner manages team billing",
      );
      expect(html).not.toContain("Last payment");
    },
  );
  it("shows imported team access alongside a separately owned subscription", async () => {
    mocks.importedSeat.mockReturnValue(true);
    mocks.billing.mockResolvedValue(plan);
    const html = await page({ checkout: "individual" });
    expect(html).toContain("Your team owner manages team billing");
    expect(html).toContain("Your separate subscription");
    expect(html).toContain("$95.00");
  });
  it("shows the end date instead of promising another charge", async () => {
    mocks.billing.mockResolvedValue({ ...plan, cancelAtPeriodEnd: true });
    const html = await page({ checkout: "individual" });
    expect(html).toContain("Access through");
    expect(html).toContain("Not renewing");
    expect(html).not.toContain("Next renewal");
  });
  it("keeps team billing with the owner and hides an unrelated expired plan", async () => {
    mocks.teammate.mockResolvedValue({ ownerId: "manager", ownerName: "Sam" });
    mocks.billing.mockResolvedValue({ ...plan, running: false });
    const html = await page({ checkout: "individual" });
    expect(html).toContain("Sam manages team billing");
    expect(html).not.toContain("Last payment");
    expect(html).not.toContain("View payment history");
    expect(html).not.toContain("Manage membership");
  });
  it.each([
    ["egghead_lifetime_access", "Lifetime membership"],
    ["egghead_staff_special_access", "Complimentary membership"],
  ])("explains %s without inventing charges", async (type, label) => {
    mocks.types.mockReturnValue([type]);
    const html = await page({ checkout: "individual" });
    expect(html).toContain(label);
    expect(html).not.toContain("Last payment");
    expect(html).not.toContain("Next renewal");
  });
  it("keeps the course link if billing is unavailable", async () => {
    mocks.billing.mockResolvedValue("unavailable");
    const html = await page({ checkout: "individual" });
    expect(html).toContain("Get help with billing");
    expect(html).toContain("Browse courses");
    expect(html).not.toContain("View payment history");
  });
});

it.each([
  ["their payment failed", "past_due", false, "Your membership has a payment problem."],
  ["they have access", "active", true, "Your account already has access."],
])(
  "a button in an old tab sells nothing to a subscriber, and says why: %s",
  async (_when, status, access, says) => {
    // Only there does the plain page sell, too.
    apex();
    mocks.headers.mockResolvedValue(new Headers({ host: "egghead.io" }));
    mocks.user.mockResolvedValue({ id: "member", email: "test@example.invalid" });
    mocks.current.mockResolvedValue({ id: "own", status });
    mocks.coverage.mockResolvedValue(access);
    const fields = form("monthly", 25);
    fields.set("returnTo", LESSON);
    const { url, html } = await pressed(fields);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      checkout: "individual",
      plan: "monthly",
      returnTo: "/lessons/intro~123",
    });
    expect(html).toContain(says);
    expect(html).not.toMatch(NOTICE);
    expect(html).not.toContain('name="priceId"');
    if (access) expect(html).toContain('href="/lessons/intro~123"');
    // The form of the plain page, without either.
    const plain = form("monthly", 25);
    plain.delete("checkout");
    const back = await pressed(plain);
    expect(back.url.search).toBe("");
    expect(back.html).toContain(says);
    expect(back.html).not.toContain('name="priceId"');
  },
);
it.each([
  ["the individual page", {}, "?checkout=individual&plan=monthly&"],
  ["the plain page", { checkout: null }, "?"],
  [
    "the plain page, from a lesson",
    { checkout: null, returnTo: LESSON },
    "?checkout=individual&plan=monthly&returnTo=%2Flessons%2Fintro~123&",
  ],
  ["a plan we don't know", { priceId: "price_unknown" }, "?checkout=individual&"],
])("any other refusal comes back with its reason: %s", async (_where, changes, address) => {
  mocks.user.mockResolvedValue({ id: "member", email: "test@example.invalid" });
  mocks.start.mockResolvedValue({ status: "refused", reason: "checkout-retry" });
  const fields = form("monthly", 25);
  for (const [name, value] of Object.entries(changes))
    if (value === null) fields.delete(name);
    else fields.set(name, value);
  await expect(startSubscriptionCheckout(fields)).rejects.toThrow(
    new Error(`redirect:/pricing${address}error=checkout-retry`),
  );
});
const NOTICE = /<output[^>]*>([^<]*)<\/output>/;
it("the notice names a way on only when it stands below it", async () => {
  apex();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  const offer = { checkout: "individual", plan: "quarterly" };
  const notice = async (query: Record<string, string>) =>
    NOTICE.exec(await page({ ...offer, ...query }))?.[1];
  const busy = "Another checkout is still open or being processed. Try again in a few minutes";
  expect(await notice({ cancelled: "1" })).toBe("Checkout cancelled.");
  expect(await notice({ error: "checkout-pending" })).toBe(`${busy}, or start again from pricing.`);
  const failed = "We couldn’t start checkout. Please try again";
  expect(await notice({ error: "checkout" })).toBe(`${failed} from pricing.`);
  // No way to a new link while sign-up is off.
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  expect(await notice({ cancelled: "1" })).toBe("Checkout cancelled.");
  expect(await notice({ error: "checkout-pending" })).toBe(`${busy}.`);
  expect(await notice({ error: "checkout" })).toBe(`${failed} in a few minutes.`);
  // A member has the plans right there, and with sign-up on they need no link either.
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  mocks.user.mockResolvedValue({ id: "member" });
  expect(await notice({ cancelled: "1" })).toBe(
    "Checkout cancelled. Choose a billing option to try again.",
  );
  expect(await notice({ error: "checkout-pending" })).toBe(`${busy}.`);
  expect(await notice({ error: "checkout" })).toBe(`${failed} in a few minutes.`);
});
it.each([
  ["they have access", () => mocks.coverage.mockResolvedValue(true), "already has access"],
  [
    "their team has more members than seats",
    () => {
      const team = { id: "team", capacityReviewRequired: true };
      mocks.current.mockResolvedValue(team);
      mocks.owned.mockResolvedValue(team);
    },
    "Choose who keeps a seat",
  ],
  ["no plan is on sale", () => mocks.products.mockResolvedValue([]), "options are unavailable", {}],
  // Closed between the page's first check and its last.
  [
    "sales close just then",
    () => mocks.writes.mockReturnValueOnce(true).mockReturnValue(false),
    "New memberships are closed.",
  ],
  [
    "they asked for a plan we don't sell",
    () => {},
    "That billing option is unavailable",
    { plan: "weekly" },
  ],
] as [string, () => void, string, Record<string, string>?][])(
  "a member who comes back isn't told to choose when no plans are shown: %s",
  async (_when, arrange, shows, query = { plan: "quarterly" }) => {
    apex();
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
    mocks.user.mockResolvedValue({ id: "member" });
    arrange();
    const html = await page({ checkout: "individual", ...query, cancelled: "1" });
    expect(NOTICE.exec(html)?.[1]).toBe("Checkout cancelled.");
    expect(html).toContain(shows);
    expect(html).not.toContain('name="priceId"');
  },
);
it("a signed-out buyer isn't sent back to pricing when sales have just closed", async () => {
  apex();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  mocks.writes.mockReturnValueOnce(true).mockReturnValue(false);
  const html = await page({ checkout: "individual", plan: "quarterly", error: "checkout-pending" });
  expect(NOTICE.exec(html)?.[1]).toMatch(/Try again in a few minutes\.$/);
  expect(html).not.toContain("Back to pricing");
});
it("a signed-out buyer whose offer ended is told to review a price only when one is shown", async () => {
  apex();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  const offer = { checkout: "individual", plan: "quarterly", error: "offer-changed" };
  const shown = await page(offer);
  expect(NOTICE.exec(shown)?.[1]).toBe(
    "Your offer has changed or expired. Review the current price and confirm your email again to continue.",
  );
  expect(shown).toContain('id="native-signup-email"');
  const gone = await page({ ...offer, plan: "weekly" });
  expect(NOTICE.exec(gone)?.[1]).toBe("Your offer has changed or expired.");
  expect(gone).toContain("That billing option is unavailable");
  mocks.writes.mockReturnValueOnce(true).mockReturnValue(false);
  const closed = await page(offer);
  expect(NOTICE.exec(closed)?.[1]).toBe("Your offer has changed or expired.");
  expect(closed).toContain("New memberships are closed.");
});
it.each([null, { id: "member" }])(
  "a repeated error that names other billing says so and shows no plans (%j)",
  async (user) => {
    apex();
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
    mocks.user.mockResolvedValue(user);
    const error = ["checkout", "billing-elsewhere"];
    const html = await page({ checkout: "individual", plan: "quarterly", error });
    expect(NOTICE.exec(html)?.[1]).toContain("You may already have an egghead subscription.");
    expect(html).toContain('href="/checkout/support"');
    // They may have paid elsewhere, so no way to a new link either.
    expect(html).not.toContain("Back to pricing");
    expect(html).not.toContain('name="priceId"');
  },
);
it("the way back keeps a page of ours to return to, and drops any other", async () => {
  apex();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  const query = { checkout: "individual", plan: "quarterly", cancelled: "1" };
  const back = 'href="/pricing?checkout=individual&amp;plan=quarterly';
  expect(await page({ ...query, returnTo: "/lessons/intro~123" })).toContain(
    back + '&amp;returnTo=%2Flessons%2Fintro~123">Back to pricing</a>',
  );
  expect(await page({ ...query, returnTo: "https://example.invalid/lessons/intro~123" })).toContain(
    back + '">Back to pricing</a>',
  );
});
it.each([{ plan: "monthly" }, { plan: "unlisted" }, { plan: ["monthly", "annual"] }])(
  "does not substitute the annual default for an unavailable or malformed plan ($plan)",
  async ({ plan }) => {
    mocks.user.mockResolvedValue({ id: "user" });
    mocks.products.mockResolvedValue([{ ...product, prices: product.prices.slice(0, 2) }]);
    const html = await page({ checkout: "individual", plan });
    expect(html).toContain("That billing option is unavailable.");
    expect(html).not.toContain('name="priceId"');
  },
);
it("existing library access wins over any plan and never shows a purchase form", async () => {
  mocks.user.mockResolvedValue({ id: "user" });
  mocks.coverage.mockResolvedValue(true);
  const html = await page({ checkout: "individual", plan: "annual" });
  expect(html).toContain('href="/courses"');
  expect(html).toContain('href="/profile"');
  expect(html).not.toContain('name="priceId"');
  expect(html).not.toContain("checkout=classic");
});
it("the checkout switch, root and team routes remain closed without reading product or user", async () => {
  expect(await page({})).toContain("New memberships are closed.");
  expect(await page({ checkout: "team" })).toContain("New memberships are closed.");
  mocks.ready.mockReturnValue(false);
  expect(await page({ checkout: "individual", plan: "monthly" })).toContain(
    "New memberships are closed.",
  );
  expect(mocks.user).not.toHaveBeenCalled();
  expect(mocks.products).not.toHaveBeenCalled();
});
it.each(["invalid-email", "unconfirmed"])(
  "with native signup off, error=%s renders exactly main's generic checkout notice (Sol r2 a1)",
  async (error) => {
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
    const offer = { checkout: "individual", plan: "monthly" };
    const generic = await page({ ...offer, error: "checkout" });
    expect(generic).toContain("We couldn’t start checkout. Please try again in a few minutes.");
    const html = await page({ ...offer, error });
    expect(html).toBe(generic);
    expect(html).not.toContain("Enter a valid email address.");
    expect(html).not.toContain("Confirm your email address to continue.");
  },
);

it.each([
  "/profile",
  "/thanks/subscription?session_id=synthetic",
  "/pricing?checkout=individual&error=checkout",
  "/pricing?checkout=individual&plan=monthly&plan=annual",
  "//example.invalid/pricing?checkout=individual&plan=annual",
])("does not add a checkout to callback %s", (path) => {
  expect(membershipLogin(path)).toBeNull();
});

it("an expired login on a pending checkout keeps the plan without offering another purchase", async () => {
  const start = individualPricing("monthly");
  expect(await login(start)).toContain("checkout=classic");
  mocks.user.mockResolvedValue({ id: "member", access: { granted: false } });
  const pending = await page({
    checkout: "individual",
    plan: "monthly",
    error: "checkout-pending",
  });
  expect(pending).toContain('name="priceId" value="egghead-pro-monthly"');
  mocks.user.mockResolvedValue(null);
  const retry = individualPricing("monthly", "resume");
  await expect(startSubscriptionCheckout(form("monthly", 25))).rejects.toThrow(
    "redirect:/login?callbackUrl=" + encodeURIComponent(retry),
  );
  const reauth = await login(retry);
  expect(reauth).toContain("Send my sign-in link");
  expect(reauth).not.toContain("checkout=classic");
  expect(mocks.start).not.toHaveBeenCalled();
  mocks.user.mockResolvedValue({ id: "member", access: { granted: false } });
  const resumed = await login(retry);
  expect(resumed).toContain('href="/pricing?checkout=individual&amp;plan=monthly&amp;resume=1"');
  expect(resumed).not.toContain("checkout=classic");
});

it("signed in, the sign-in page leads on: to the courses with access, to the account without", async () => {
  mocks.user.mockResolvedValue({ id: "member", access: { granted: true } });
  expect(await loginLinks("/")).toEqual([["/courses", "Browse courses"], accountLink]);
  // They came for a page, so that is the way on.
  expect(await loginLinks("/lessons/intro~123")).toEqual([["/lessons/intro~123", "Continue"]]);
  // A team's owner without a seat looks like this too. Never a second plan for them.
  mocks.user.mockResolvedValue({ id: "owner", access: { granted: false } });
  expect(await loginLinks("/")).toEqual([accountLink]);
  expect(await loginLinks("//example.invalid")).toEqual([accountLink]);
  expect(await loginLinks("/profile")).toEqual([["/profile", "Continue"]]);
});

function apex() {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
}

it("on egghead.io, sign-in says who gets a link and where new people go", async () => {
  const note = "We only send a link to an address that has an account.";
  expect(await login("/")).not.toContain(note);
  apex();
  const html = await login("/some-course/some-lesson");
  expect(html).toContain(note);
  expect(html).toMatch(/href="\/pricing"[^>]*>See membership plans</);
});

it("the way from sign-in to the plans keeps the lesson, and nothing else", async () => {
  apex();
  const plans = async (callback: string) =>
    /href="([^"]*)"[^>]*>See membership plans</.exec(await login(callback))?.[1];
  const kept = "/pricing?checkout=individual&amp;returnTo=%2Flessons%2Fintro~123";
  expect(await plans(lesson)).toBe(kept);
  expect(await plans(individualPricing("monthly", "start", lesson))).toBe(kept);
  expect(await plans(individualPricing("monthly", "resume", lesson))).toBe(kept);
  expect(await plans(individualPricing("monthly", "start", lesson) + "&ppp=1")).toBe(kept);
  // Whichever page names one, only a lesson, a course or a playlist counts.
  expect(await plans(`/profile?returnTo=${lesson}`)).toBe(kept);
  const others = [
    "/",
    "/profile",
    "/profile?returnTo=/profile",
    "/some-course/some-lesson",
    lesson + "?next=/profile",
    individualPricing("monthly"),
    individualPricing("monthly") + "&returnTo=%2F%2Fexample.invalid",
  ];
  const seen = await mapInOrder(others, (other) => plans(other));
  expect(new Set(seen)).toEqual(new Set(["/pricing"]));
});

it("opens bare apex pricing, preserving the plan and eligibility through sign-in", async () => {
  apex();
  expect(await page({})).toContain(individualSignIn("annual"));
  const html = await page({ plan: "quarterly" });
  expect(html).toContain(individualSignIn("quarterly"));
  expect(html).not.toContain("checkout=classic");
  expect(await login(individualPricing("quarterly"))).not.toContain("checkout=classic");
  mocks.user.mockResolvedValue({ id: "buyer" });
  expect(await page({ plan: "quarterly" })).toContain(
    'name="priceId" value="egghead-pro-quarterly"',
  );
  expect(await page({ plan: "unknown" })).not.toContain('name="priceId"');
  mocks.coverage.mockResolvedValue(true);
  expect(await page({})).not.toContain('name="priceId"');
});

it("lets a new buyer sign up from an old classic link on the apex", async () => {
  apex();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  expect(await page({})).toContain('id="native-signup-email"');
  const html = await page({ checkout: "classic", plan: "monthly" });
  expect(html).toContain('id="native-signup-email"');
  // The form has the plan they chose: its sign-in link reads the same prop.
  expect(html).toContain(individualSignIn("monthly"));
  expect(html).not.toContain("checkout=classic");
  mocks.user.mockResolvedValue({ id: "buyer" });
  expect(await page({ checkout: "classic", plan: "monthly" })).toContain(
    'name="priceId" value="egghead-pro-monthly"',
  );
});

it("tells everyone who asked for a link which email to open, and where to write if nothing comes", () => {
  const html = renderToStaticMarkup(<CheckEmailPage />);
  expect(html).toContain(
    "If you’ve asked more than once, open the newest email. If no new one comes, try the last one we sent, or ask again later.",
  );
  // No one time is right for everybody.
  expect(html).not.toMatch(/\d+ minutes/);
  expect(html).toContain("Nothing after a few minutes? Email");
  expect(html).toContain('href="mailto:support@egghead.io"');
});

it.each([{ checkout: "team" }, { checkout: "other" }, { checkout: ["classic", "individual"] }])(
  "rejects unsupported apex selectors before account or catalog reads %j",
  async (query) => {
    apex();
    expect(await page(query)).toContain("New memberships are closed.");
    expect(mocks.products).not.toHaveBeenCalled();
    expect(mocks.user).not.toHaveBeenCalled();
  },
);

it.each([{}, { checkout: "classic" }, { checkout: "individual" }])(
  "pauses apex sales before account or catalog reads %j",
  async (query) => {
    apex();
    mocks.ready.mockReturnValue(false);
    expect(await page(query)).toContain("New membership sales are paused.");
    expect(mocks.products).not.toHaveBeenCalled();
    expect(mocks.user).not.toHaveBeenCalled();
  },
);

it("quotes a signed-in offer, conveys renewal terms, and rejects stacked submissions", async () => {
  mocks.user.mockResolvedValue({ id: "member", email: "synthetic@example.invalid" });
  const row = {
    selection: "coupon:SAVE",
    coupon: "synthetic-private-id",
    interval: "monthly",
    duration: { kind: "once" },
    expiresAt: null,
    amount: { amountOffCents: 999 },
  };
  discountRows.current = [row, { ...row, selection: "sale", amount: { percentOff: 20 } }];
  const query = { checkout: "individual", plan: "monthly", coupon: "SAVE" };
  expect(await page(query)).not.toContain("discountKey");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  const html = await page(query);
  expect(html).toContain("$15.01");
  expect(html).toContain("Then $25.00 every month");
  expect(html).not.toContain(row.coupon);
  expect(html).toContain('name="quotedCents" value="1501"');
  const key = html.match(/name="discountKey" value="([a-f0-9]{64})"/)?.[1];
  if (!key) throw new Error("Missing key");
  expect(await page({ checkout: "individual", plan: "monthly" })).toContain(
    'name="quotedCents" value="2000"',
  );
  const invalid = [{ coupon: "BAD" }, { ppp: "1" }, { coupon: ["SAVE", "SAVE"] }];
  const pages = await Promise.all(invalid.map((patch) => page({ ...query, ...patch })));
  for (const result of pages) expect(result).not.toContain('name="quotedCents"');
  const fields = form("monthly", 25);
  fields.set("quotedCents", "1501");
  fields.set("discountKey", key);
  fields.set("discountSelection", row.selection);
  mocks.start.mockResolvedValue({ status: "ready", url: "https://checkout.example.test" });
  await expect(startSubscriptionCheckout(fields)).rejects.toThrow(
    "redirect:https://checkout.example.test",
  );
  expect(mocks.start).toHaveBeenCalledWith(
    expect.objectContaining({ discount: { key, selection: row.selection }, quotedCents: "1501" }),
  );
  fields.append("discountSelection", "ppp");
  await expect(startSubscriptionCheckout(fields)).rejects.toThrow("invalid-product");
  expect(mocks.start).toHaveBeenCalledOnce();
});

it.each([undefined, "0", "true"])(
  "keeps the classic /pricing picker and multi-seat checkout with team flag %s",
  async (flag) => {
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", flag);
    mocks.production.mockReturnValue(false);
    mocks.user.mockResolvedValue({ id: "buyer", email: "buyer@example.invalid" });
    const html = await page({});
    expect(html).toContain('id="subscription-seats"');
    expect(html).toContain("2+ seats create a team account.");
    expect(html).not.toContain('name="orderKey"');
    const classic = form("annual", 710);
    classic.delete("checkout");
    classic.set("quantity", "5");
    mocks.start.mockResolvedValue({ status: "created", url: "https://checkout.stripe.com/legacy" });
    await expect(startSubscriptionCheckout(classic)).rejects.toThrow(
      "redirect:https://checkout.stripe.com/legacy",
    );
    expect(mocks.start).toHaveBeenCalledWith(
      expect.objectContaining({ quantity: 5, offer: null, quotedCents: "71000" }),
    );
  },
);

it.each([
  ["0", "0", "in a few minutes"],
  ["0", "1", "in a few minutes"],
  ["1", "0", "from pricing"],
])(
  "keeps offer-changed on the previous payment help screen with signup %s and discounts %s",
  async (signup, discounts, again) => {
    apex();
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", signup);
    vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", discounts);
    const html = await page({ checkout: "individual", plan: "monthly", error: "offer-changed" });
    expect(html).toContain(`We couldn’t start checkout. Please try again ${again}.`);
    expect(html).toContain('href="/profile"');
    expect(html).toContain('href="/checkout/support"');
    expect(html).not.toContain("Review the current price");
    expect(html).not.toContain("native-signup-email");
    expect(html).not.toContain("callbackUrl=");
  },
);

it("offers the guest discount only with both switches and shows the price again on a change", async () => {
  apex();
  const query = { checkout: "individual", plan: "monthly", coupon: "SAVE" };
  discountRows.current = [
    {
      selection: "coupon:SAVE",
      interval: "monthly",
      coupon: "synthetic-private-id",
      amount: { amountOffCents: 999 },
      duration: { kind: "once" },
      expiresAt: null,
    },
  ];
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  expect(await page(query)).not.toContain("$15.01");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  const html = await page(query);
  expect(html).toContain("$15.01");
  expect(html).toContain("Then $25.00 every month");
  expect(html).toContain('id="native-signup-email"');
  expect(html).not.toContain("synthetic-private-id");
  expect(await page({ ...query, coupon: "UNKNOWN" })).not.toContain("native-signup-email");
  const changed = await page({ checkout: "individual", plan: "monthly", error: "offer-changed" });
  expect(changed).toContain("Review the current price");
  expect(changed).toContain('id="native-signup-email"');
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  expect(await page(query)).not.toContain("$15.01");
});

it.each([
  { selection: "coupon:CODE", query: { coupon: "CODE" }, country: "US", suffix: "coupon=CODE" },
  { selection: "ppp", query: { ppp: "1" }, country: "SK", suffix: "ppp=1" },
])("keeps $selection on the guest sign-in link", async ({ selection, query, country, suffix }) => {
  apex();
  mocks.headers.mockResolvedValue(new Headers({ "x-vercel-ip-country": country }));
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  discountRows.current = [
    {
      selection,
      interval: "monthly",
      coupon: "private-id",
      amount: { percentOff: 45 },
      duration: { kind: "forever" },
      expiresAt: null,
    },
  ];
  const html = await page({ checkout: "individual", plan: "monthly", ...query });
  const callback = "/pricing?checkout=individual&plan=monthly&" + suffix;
  expect(html).toContain('href="/login?callbackUrl=' + encodeURIComponent(callback) + '"');
  expect(membershipLogin(callback)).toEqual({ signup: null });
  expect(html).not.toContain("private-id");
  const withLesson =
    "/pricing?checkout=individual&plan=monthly&returnTo=%2Flessons%2Fintro~123&" + suffix;
  const fromLesson = await page({
    checkout: "individual",
    plan: "monthly",
    returnTo: lesson,
    ...query,
  });
  expect(fromLesson).toContain('href="/login?callbackUrl=' + encodeURIComponent(withLesson) + '"');
  expect(safeCallbackPath(withLesson)).toBe(withLesson);
  expect(membershipLogin(withLesson)).toEqual({ signup: null });
});

const lesson = "/lessons/intro~123";

it("does not attach a guest checkout to a different signed-in account", async () => {
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  mocks.user.mockResolvedValue({ id: "other" });
  const fields = new FormData();
  fields.set("plan", "monthly");
  fields.set("t", "synthetic");
  fields.set("priceId", "egghead-pro-monthly");
  await expect(continueNativeSignupCheckout(fields)).rejects.toThrow(
    "redirect:" + individualPricing("monthly"),
  );
  expect(mocks.user).toHaveBeenCalledOnce();
  expect(mocks.start).not.toHaveBeenCalled();
});

it.each([lesson, "/courses/react", "/courses/react/intro", "/playlists/intro"])(
  "accepts supported content path %s without treating it as a membership callback",
  (path) => {
    expect(contentReturnPath(path)).toBe(path);
    expect(safeCallbackPath(path)).toBe(path);
    expect(signInLinkNext(path)).toBe(path);
    expect(membershipLogin(path)).toBeNull();
  },
);

it("keeps the lesson through plan choice, login, an expired session, checkout and cancellation", async () => {
  const query = { checkout: "individual", plan: "monthly", returnTo: lesson };
  const callback = "/pricing?checkout=individual&plan=monthly&returnTo=%2Flessons%2Fintro~123";
  const signIn = "/login?callbackUrl=" + encodeURIComponent(callback);
  expect(await page(query)).toContain('href="' + signIn + '"');
  expect(safeCallbackPath(callback)).toBe(callback);
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  expect(await page(query)).toContain('href="' + signIn + '"');
  const fields = form("monthly", 25);
  fields.set("returnTo", lesson);
  const resume = individualPricing("monthly", "resume", lesson);
  await expect(startSubscriptionCheckout(fields)).rejects.toThrow(
    "redirect:/login?callbackUrl=" + encodeURIComponent(resume),
  );
  expect(signInLinkNext(resume)).toBe(resume);
  expect(membershipLogin(resume)).toEqual({ signup: null });
  mocks.user.mockResolvedValue({
    id: "buyer",
    email: "buyer@example.invalid",
    access: { granted: false },
  });
  expect(await login(callback)).toContain('href="' + callback.replaceAll("&", "&amp;") + '"');
  const html = await page({ ...query, cancelled: "1" });
  expect(html).toContain('name="returnTo" value="' + lesson + '"');
  expect(html).toContain('name="priceId" value="egghead-pro-monthly"');
  mocks.start.mockResolvedValue({ status: "refused", reason: "checkout-pending" });
  await expect(startSubscriptionCheckout(fields)).rejects.toThrow(
    "redirect:" + callback + "&error=checkout-pending",
  );
  expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ returnTo: lesson }));
  mocks.coverage.mockResolvedValue(true);
  expect(await page(query)).toContain('href="' + lesson + '"');
});

it("the pricing page gives the email form the lesson they came from", async () => {
  apex();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  const given = async (query: Record<string, string | string[]>) => {
    forms.length = 0;
    expect(await page(query)).toContain('id="native-signup-email"');
    expect(forms).toHaveLength(1);
    return forms[0]?.returnTo;
  };
  const pages = [{}, { checkout: "individual" }, { checkout: "classic", plan: "monthly" }];
  await mapInOrder(pages, async (query) => {
    expect(await given({ ...query, returnTo: lesson })).toBe(lesson);
    expect(await given(query)).toBeNull();
    expect(await given({ ...query, returnTo: [lesson, lesson] })).toBeNull();
  });
  await mapInOrder(invalidReturns, async (value) => {
    expect(await given({ returnTo: value })).toBeNull();
  });
});

/** What the browser shows for a link with this code behind the `#`. */
const reviewed = async (code: string | null, query: Record<string, string>) =>
  renderToStaticMarkup(<>{await reviewSignupLink(code, query)}</>);

it("the page behind the emailed link keeps the lesson, and so does every way back from it", async () => {
  apex();
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  const open = (query: Record<string, string | string[]>) =>
    markup(<SignupCheckoutPage searchParams={Promise.resolve({ plan: "monthly", ...query })} />);
  const pricing = individualPricing("monthly", "start", lesson);
  const back = `href="${pricing.replaceAll("&", "&amp;")}"`;
  const field = `name="returnTo" value="${lesson}"`;
  expect(await open({ t: "synthetic", returnTo: lesson })).toContain(field);
  expect(await open({ returnTo: lesson, expired: "1" })).toContain(back);
  // Without a code in the address the browser looks behind the `#`, and asks us what it's for.
  const waiting = await open({ returnTo: lesson });
  expect(waiting).toContain("turn on JavaScript in your browser");
  expect(waiting).not.toMatch(/<button|<form/);
  const sent = await open({ t: "synthetic", returnTo: lesson });
  const query = { plan: "monthly", returnTo: lesson };
  const asked = await reviewed("synthetic", query);
  expect(asked).toContain(field);
  expect(asked).toContain('name="t" value="synthetic"');
  expect(asked.match(/<input[^>]*>/g)).toEqual(sent.match(/<input[^>]*>/g));
  expect(await reviewed(null, query)).toContain(back);
  expect(await reviewed("", query)).toContain(back);
  // Nothing is sold while the library is free, here as on the page.
  vi.stubEnv("EGGHEAD_FREE_MODE", "1");
  await expect(reviewed("synthetic", query)).rejects.toThrow(new Error("redirect:/courses"));
  expect(redirected.how).toBe("replace");
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  const plain = await open({ t: "synthetic", returnTo: [lesson, lesson] });
  expect(plain).toContain("Continue to payment");
  expect(plain).not.toContain("returnTo");
  // Signed in since, on another account.
  mocks.user.mockResolvedValue({ id: "other" });
  const fields = new FormData();
  fields.set("plan", "monthly");
  fields.set("returnTo", lesson);
  await expect(continueNativeSignupCheckout(fields)).rejects.toThrow(
    new Error("redirect:" + pricing),
  );
  // Looking at the link leaves no page in between that Back would end up on.
  redirected.how = undefined;
  await expect(reviewed("synthetic", query)).rejects.toThrow(new Error("redirect:" + pricing));
  expect(redirected.how).toBe("replace");
  fields.append("returnTo", lesson);
  await expect(continueNativeSignupCheckout(fields)).rejects.toThrow(
    new Error("redirect:" + individualPricing("monthly")),
  );
});

it("does not reuse a Stripe attempt with different return URLs", () => {
  const request = {
    country: "US",
    quantity: 1,
    productId: product.id,
    priceId: product.price.id,
    now: 10,
    token: "one",
    returnTo: lesson,
  };
  const first = decideCheckoutReservation({ ...request, current: null });
  if (first.kind !== "replace") throw new Error("Expected reservation");
  const pending = readCheckoutReservation(first.reservation);
  expect(pending?.returnTo).toBe(lesson);
  const current = { ...first.reservation, sessionId: "previous" };
  expect(decideCheckoutReservation({ ...request, current }).kind).toBe("reuse");
  const changed = { ...request, returnTo: "/lessons/next", token: "two" };
  expect(decideCheckoutReservation({ ...changed, current: pending }).kind).toBe("pending");
  expect(decideCheckoutReservation({ ...changed, current })).toEqual({
    kind: "expire",
    sessionId: "previous",
  });
});

const readable = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

async function markup(element: React.ReactElement) {
  const stream = await renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}

it.each([
  "/pricing",
  "/login?callbackUrl=/pricing",
  "/synthetic-course/pro-lesson",
  "/q/react?sort=recent&page=2#results",
  "/profile/progress",
  "/team/invite/example.signature",
])(
  "preserves an existing login callback for %s without making it a checkout return",
  async (path) => {
    const link = new URL("/login?callbackUrl=" + encodeURIComponent(path), "https://egghead.io");
    const callback = link.searchParams.get("callbackUrl");
    expect(safeCallbackPath(callback)).toBe(path);
    expect(signInLinkNext(callback)).toBe(path);
    expect(contentReturnPath(callback)).toBeNull();
    mocks.user.mockResolvedValue({ id: "buyer", access: { granted: false } });
    expect(await login(path)).toContain('href="' + path.replaceAll("&", "&amp;") + '"');
  },
);

it.each(unsafeCallbacks)("rejects unsafe callbacks at both sign-in entries %#", async (value) => {
  expect(safeCallbackPath(value)).toBe("/");
  expect(signInLinkNext(value)).toBe("/");
  const link = await markup(
    <SignInLinkPage searchParams={Promise.resolve({ t: "a".repeat(43), next: value })} />,
  );
  expect(link).toContain('name="next" value="/"');
  mocks.user.mockResolvedValue({ id: "buyer", access: { granted: false } });
  expect(await loginLinks(value)).toEqual([accountLink]);
});

it("the sign-in link page has the same button for a link that brings an old account back", async () => {
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", "1");
  vi.stubEnv("EGGHEAD_AUTH_ENABLED", "true");
  const sealed = "eyJ.x_y-z..Q";
  const code = "a".repeat(43);
  const linkPage = (query: Record<string, string | string[]>) =>
    markup(<SignInLinkPage searchParams={Promise.resolve(query)} />);
  const usual = await linkPage({ t: code, next: "/lessons/intro" });
  expect(usual).toContain(`name="t" value="${code}"`);
  const over = "No link here.";
  // The server never sees that part, so it says what to do if no script runs, and offers no
  // button that would do nothing.
  const waiting = await linkPage({ next: "/lessons/intro" });
  expect(waiting).toContain("turn on JavaScript in your browser");
  expect(waiting).not.toMatch(/<button|<form/);
  expect(waiting).toContain(">One more step</h1>");
  // Then the browser puts it into the same form.
  const from = (hash: string, oldAccounts = true, signedInAs: string | null = null) =>
    renderToStaticMarkup(
      <LinkFrom
        hash={hash}
        next="/lessons/intro"
        oldAccounts={oldAccounts}
        over={over}
        signedInAs={signedInAs}
      />,
    );
  const button = from(`#t=${code}`);
  // It can't be taken for the login page, whose heading and button say "Sign in".
  expect(readable(button)).toBe(
    "One more step Opening the link doesn’t sign you in. Press the button to finish. Finish signing in",
  );
  // Posted, so the code is never in the address of a request.
  expect(button).toContain('<form action="/signin/link/continue" method="post">');
  expect(usual).toContain(button);
  expect(from(`#t=${code}`, false)).toBe(button);
  expect(from(`#a=${sealed}`)).toBe(
    button.replace(`name="t" value="${code}"`, `name="a" value="${sealed}"`),
  );
  // Signed in already, they hear as whom, and can still use either link.
  const signedIn = from(`#t=${code}`, true, "ann@example.invalid");
  expect(from(`#a=${sealed}`, true, "ann@example.invalid")).toBe(
    signedIn.replace(`name="t" value="${code}"`, `name="a" value="${sealed}"`),
  );
  mocks.user.mockResolvedValue({ id: "ann", email: "ann@example.invalid" });
  const earlier = await linkPage({ t: code, next: "/lessons/intro" });
  expect(earlier.replaceAll("<!-- -->", "")).toContain(signedIn);
  // Off, a link of that kind is over.
  expect(from(`#a=${sealed}`, false)).toBe(over);
  for (const hash of [
    "",
    "#",
    "#a=",
    "#a=me@example.test",
    '#a="><script>',
    `#a=${"a".repeat(2001)}`,
    "#t=",
    `#t=${code}a`,
    `#t=${"a".repeat(42)}%22`,
    `#next=${code}`,
  ])
    expect(from(hash)).toBe(over);
});

const formIn = (html: string) => /<form.*?<button/.exec(html)?.[0];
it("the sign-in link page tells somebody signed in as whom, and where to go on", async () => {
  const linkPage = (next: string) =>
    markup(<SignInLinkPage searchParams={Promise.resolve({ t: "a".repeat(43), next })} />);
  const visitor = await linkPage("/team/invite/synthetic.code");
  mocks.user.mockResolvedValue({ id: "ann", email: "ann@example.invalid" });
  const html = await linkPage("/team/invite/synthetic.code");
  expect(readable(html)).toContain(
    "You’re already signed in This browser is signed in as ann@example.invalid . Continue Is this link for another account? Sign in with this link",
  );
  expect(readable(html)).not.toMatch(/Finish signing in|Press the button/);
  // It goes on without using the link, to where the link leads.
  expect(html).toMatch(/<a [^>]*href="\/team\/invite\/synthetic\.code"[^>]*>Continue<\/a>/);
  // And the button sends the very form everybody else gets.
  expect(formIn(html)).toContain('method="post"');
  expect(formIn(html)).toBe(formIn(visitor));
  // One check says where both lead.
  for (const refused of await Promise.all(unsafeCallbacks.map(linkPage))) {
    expect(refused).toMatch(/<a [^>]*href="\/"[^>]*>Continue<\/a>/);
    expect(refused).toContain('name="next" value="/"');
  }
  // Without an address to show, it's the page everybody else gets.
  const nobody = [null, { id: "ann" }, { id: "ann", email: " " }, { email: "ann@example.invalid" }];
  for (const user of nobody) mocks.user.mockResolvedValueOnce(user);
  const pages = await Promise.all(nobody.map(() => linkPage("/team/invite/synthetic.code")));
  expect(new Set(pages)).toEqual(new Set([visitor]));
});

it("the sign-in link page without a link says it didn't work, and where to get a new one", () => {
  const html = renderToStaticMarkup(<NoLink />);
  expect(readable(html)).toBe(
    "This link didn’t work It’s incomplete or no longer valid. Get a new link",
  );
  expect(html).toContain('href="/login"');
  expect(html).not.toMatch(/<button|<form/);
});

it.each(invalidReturns)(
  "discards invalid checkout return %# at every sign-in and pricing entry",
  async (value) => {
    expect(contentReturnPath(value)).toBeNull();
    const nested = individualPricing("annual") + "&returnTo=" + encodeURIComponent(value);
    expect(safeCallbackPath(nested)).toBe("/");
    expect(signInLinkNext(nested)).toBe("/");
    const query = { callbackUrl: value, next: value, returnTo: value };
    vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
    const guest = await markup(
      <SignupCheckoutPage searchParams={Promise.resolve({ t: "synthetic", ...query })} />,
    );
    expect(guest).toContain("Continue to payment");
    expect(guest).not.toMatch(/callbackUrl|name="next"|returnTo/);
    const asked = await reviewed("synthetic", query);
    expect(asked).toContain("Continue to payment");
    expect(asked).not.toMatch(/callbackUrl|name="next"|returnTo/);
    const spent = await markup(
      <SignupCheckoutPage searchParams={Promise.resolve({ expired: "1", ...query })} />,
    );
    expect(spent).toContain("Back to pricing");
    expect(spent).not.toContain("returnTo");
    mocks.user.mockResolvedValue({
      id: "buyer",
      email: "buyer@example.invalid",
      access: { granted: false },
    });
    expect(await loginLinks(nested)).toEqual([accountLink]);
    expect(await page({ checkout: "individual", ...query })).not.toContain('name="returnTo"');
    const fields = form("annual", 150);
    fields.set("returnTo", value);
    mocks.start.mockResolvedValue({ status: "refused", reason: "checkout-pending" });
    await expect(startSubscriptionCheckout(fields)).rejects.toThrow(
      "redirect:" + individualPricing("annual") + "&error=checkout-pending",
    );
    expect(mocks.start.mock.calls[0]?.[0]).not.toHaveProperty("returnTo");
  },
);

it("keeps team welcome and profile destinations separate from lesson returns and rejects duplicate choices", async () => {
  expect(signInLinkNext("/team")).toBe("/team");
  expect(contentReturnPath("/team")).toBeNull();
  for (const path of ["/profile", "/profile/progress", "/team", "/team/invite/example.signature"])
    expect(safeCallbackPath(path)).toBe(path);
  mocks.user.mockResolvedValue({ id: "buyer", access: { granted: true } });
  expect(await login([lesson, lesson])).not.toContain(lesson);
  expect(await page({ checkout: "individual", returnTo: [lesson, lesson] })).not.toContain(
    'name="returnTo"',
  );
});

for (const { row, country, query, first, subtotal } of discountedOffers) {
  it(`shows today's price and renewal terms for ${row.interval} ${row.coupon}`, async () => {
    mocks.user.mockResolvedValue({ id: "buyer" });
    mocks.headers.mockResolvedValue(new Headers({ "x-vercel-ip-country": country }));
    vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
    discountRows.current = [row];
    const html = await page({ checkout: "individual", plan: row.interval, ...query });
    const today = "$" + (first / 100).toFixed(first % 100 === 0 ? 0 : 2);
    const full = "$" + (subtotal / 100).toFixed(2);
    const cadence = { monthly: "month", quarterly: "3 months", annual: "year" }[row.interval];
    expect(html).toContain(`name="quotedCents" value="${first}"`);
    expect(html).toContain(`${today} due today`);
    const renewal =
      row.duration.kind === "once"
        ? `Then ${full} every ${cadence}.`
        : row.duration.kind === "forever"
          ? `${today} every ${cadence}.`
          : `${today} every ${cadence} for the first 4 months, then ${full} every ${cadence}.`;
    expect(html).toContain(renewal);
  });
}

it("keeps a discounted buyer with possible prior billing away from both payment paths", async () => {
  mocks.user.mockResolvedValue({ id: "buyer" });
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  discountRows.current = discountedOffers.map((offer) => offer.row);
  const html = await page({
    checkout: "individual",
    plan: "monthly",
    coupon: "fixed-once",
    error: "billing-elsewhere",
  });
  expect(html).toContain('href="/profile"');
  expect(html).toContain('href="/checkout/support"');
  expect(html).not.toContain('name="priceId"');
  expect(html).not.toContain("checkout=classic");
});
