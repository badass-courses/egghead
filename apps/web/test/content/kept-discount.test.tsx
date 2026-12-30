import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Someone chose a coupon or their regional price, and something went wrong. Wherever
// they land next still has it, as long as it holds for that plan.

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  start: vi.fn(),
  headers: vi.fn(),
  ready: vi.fn(),
  quote: vi.fn(),
  offers: vi.fn(),
  click: vi.fn(),
}));
vi.mock("../../src/subscriptions/discount-catalog", () => ({
  loadDiscounts: async () =>
    process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] === "1" ? mocks.offers() : [],
}));
vi.mock("next/headers", () => ({ headers: mocks.headers }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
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
  membershipCheckoutOrigin: () => "https://egghead.io",
}));
vi.mock("../../src/subscriptions/request-checkout", () => ({
  subscriptionCheckoutAtRequest: mocks.ready,
}));
vi.mock("../../src/subscriptions/checkout", () => ({ createMembershipCheckout: mocks.start }));
vi.mock("../../src/subscriptions/production", () => ({ productionWriterRequested: () => true }));
vi.mock("../../src/subscriptions/write-policy", () => ({ membershipWritesAllowed: () => true }));
vi.mock("../../src/access/evaluate", () => ({
  evaluateContentAccessForUser: async () => ({ granted: false, entitlementTypes: [] }),
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: async () => null,
  hasLibraryAccess: async () => false,
}));
vi.mock("../../src/subscriptions/team", () => ({ getOwnedTeamSubscription: async () => null }));
vi.mock("../../src/subscriptions/billing", () => ({
  membershipIntervalLabel: (interval: string) => interval,
}));
vi.mock("../../src/subscriptions/database", async (original) => ({
  ...(await original<object>()),
  getMembershipDatabase: () => null,
}));
vi.mock("../../src/signup/native-signup-intent-store", async (original) => ({
  ...(await original<object>()),
  hasSignupQuote: (token: string) => token === "with-offer",
  reviewSignupQuote: mocks.quote,
  quotedLinkLostOffer: async () => false,
}));
vi.mock("../../src/signup/native-signup-checkout", () => ({ continueSignupCheckout: mocks.click }));
vi.mock("../../src/signup/native-signup-checkout-runtime", () => ({
  runtimeSignupCheckoutDeps: () => ({}),
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: async () => [product],
  membershipPrices: (offered: { prices: unknown[] }) => offered.prices,
}));
import LoginPage from "../../src/app/login/page";
import { startNativeSignup, startSubscriptionCheckout } from "../../src/app/pricing/actions";
import PricingPage from "../../src/app/pricing/page";
import { continueNativeSignupCheckout } from "../../src/app/signup/checkout/actions";
import SignupCheckoutPage from "../../src/app/signup/checkout/page";
import { displayDiscount, keptDiscount } from "../../src/subscriptions/discount-pricing";
import { membershipLogin } from "../../src/subscriptions/individual-pricing";
import { safeCallbackPath } from "../../src/server/auth-callback-path";

const product = {
  id: "egghead-pro",
  name: "Pro",
  fields: {},
  price: { id: "egghead-pro-monthly" },
  prices: [
    {
      id: "egghead-pro-monthly",
      productId: "egghead-pro",
      status: 1,
      unitAmount: 25,
      fields: {
        offer: { offered: true },
        stripe: {
          active: true,
          supported: false,
          type: "recurring",
          currency: "usd",
          unitAmountMinor: null,
          recurring: { interval: "month", intervalCount: 1 },
        },
      },
    },
  ],
};
const LESSON = "/lessons/intro~123";
const PLAN = "/pricing?checkout=individual&plan=monthly";
const KEPT = "&returnTo=%2Flessons%2Fintro~123";
type Choice = {
  selection: string;
  query: Record<string, string>;
  country: string;
  suffix: string;
};
const choices: readonly Choice[] = [
  { selection: "coupon:CODE", query: { coupon: "CODE" }, country: "US", suffix: "&coupon=CODE" },
  { selection: "ppp", query: { ppp: "1" }, country: "SK", suffix: "&ppp=1" },
];

const rows = (...selections: string[]) =>
  selections.map((selection) => ({
    selection,
    interval: "monthly",
    coupon: "private-id",
    amount: { percentOff: selection === "coupon:SMALLER" ? 10 : 45 },
    duration: { kind: "forever" },
    expiresAt: null,
  }));
/** What an address keeps when the coupon tables can't be read. */
const keptUnread = (query: Record<string, string | string[]>) =>
  keptDiscount(query, "monthly", "US", null);
const onSale = (...selections: string[]) => mocks.offers.mockResolvedValue(rows(...selections));
function choose({ selection, country }: Pick<Choice, "selection" | "country">) {
  onSale(selection);
  mocks.headers.mockResolvedValue(
    new Headers({
      host: "egghead.io",
      origin: "https://egghead.io",
      "x-vercel-ip-country": country,
    }),
  );
}
async function markup(element: React.ReactElement) {
  const stream = await renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}
const params = (address: string) =>
  Promise.resolve(Object.fromEntries(new URLSearchParams(address.split("?")[1])));
const pricing = (address: string) => markup(<PricingPage searchParams={params(address)} />);
const emailed = (address: string) => markup(<SignupCheckoutPage searchParams={params(address)} />);
/** Where a page redirects to: the one behind the emailed link, or pricing. */
async function leaves(address: string) {
  const thrown: string[] = [];
  const Page = address.startsWith("/pricing") ? PricingPage : SignupCheckoutPage;
  const page = <Page searchParams={params(address)} />;
  const stream = await renderToReadableStream(page, {
    onError: (error) => {
      thrown.push(error instanceof Error ? error.message : "no error");
    },
  });
  await stream.allReady;
  return thrown.join().replace("redirect:", "");
}
/** Where the link with this text leads. */
function link(html: string, text: string) {
  const href = new RegExp(`href="([^"]*)"[^>]*>\\s*${text}<`).exec(html)?.[1];
  return href?.replaceAll("&amp;", "&");
}
/** Everything the page's form sends. */
function fields(html: string) {
  const data = new FormData();
  for (const [, name = "", value = ""] of html.matchAll(
    /<input[^>]*type="hidden"[^>]*name="([^"]*)" value="([^"]*)"/g,
  ))
    if (!name.startsWith("$")) data.set(name, value);
  return data;
}
/** What the signed-in form sends for that choice. */
function signedIn(choice: Choice) {
  const data = guest(choice);
  data.set("checkout", "individual");
  data.set("productId", product.id);
  data.set("priceId", "egghead-pro-monthly");
  data.set("quantity", "1");
  return data;
}
/** What "Send the link" sends for it. */
function guest({ selection, query, country }: Choice) {
  const offer = displayDiscount(query, "monthly", country, rows(selection));
  if (!offer || offer === "unavailable") throw new Error("Missing offer");
  const data = new FormData();
  data.set("email", "buyer@example.invalid");
  data.set("confirmed", "1");
  data.set("plan", "monthly");
  data.set("returnTo", LESSON);
  data.set("discountSelection", offer.selection);
  data.set("discountKey", offer.key);
  data.set("quotedCents", String(offer.total));
  return data;
}
const destination = async (action: Promise<unknown>) => {
  const thrown = await action.then(
    () => "no redirect",
    (error: unknown) => (error instanceof Error ? error.message : "no error"),
  );
  return thrown.replace(/^redirect:/, "");
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("React", React);
  mocks.user.mockResolvedValue(null);
  mocks.ready.mockReturnValue(true);
  mocks.start.mockResolvedValue({ status: "refused", reason: "checkout-pending" });
  onSale();
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(choices)("a signed-in buyer keeps $selection through a failure", async (choice) => {
  choose(choice);
  const buyer = { id: "buyer", email: "buyer@example.invalid", access: { granted: false } };
  mocks.user.mockResolvedValue(buyer);
  const data = signedIn(choice);
  const address = await destination(startSubscriptionCheckout(data));
  expect(address).toBe(PLAN + KEPT + choice.suffix + "&error=checkout-pending");
  // The page there offers the same price again.
  const again = fields(await pricing(address));
  for (const name of ["discountSelection", "discountKey", "quotedCents", "returnTo"])
    expect(again.get(name)).toBe(data.get(name));

  // Their session is gone: sign-in leads back to the same price.
  mocks.user.mockResolvedValue(null);
  const login = new URL(await destination(startSubscriptionCheckout(data)), "https://egghead.io");
  const callback = login.searchParams.get("callbackUrl");
  if (!callback) throw new Error("Missing callback");
  expect(callback).toBe(PLAN + "&resume=1" + KEPT + choice.suffix);
  expect(safeCallbackPath(callback)).toBe(callback);
  expect(membershipLogin(callback)).toEqual({ signup: null });
  mocks.user.mockResolvedValue(buyer);
  expect(fields(await pricing(callback)).get("discountKey")).toBe(data.get("discountKey"));

  // It ended meanwhile: the usual price, with a button.
  onSale();
  const ended = await destination(startSubscriptionCheckout(data));
  expect(ended).toBe(PLAN + KEPT + "&error=checkout-pending");
  expect(fields(await pricing(ended)).get("quotedCents")).toBe("2500");
});

it.each([
  ["a coupon that ended", choices[0], { selection: "coupon:OTHER", country: "US" }],
  ["a regional price that ended", choices[1], { selection: "sale", country: "SK" }],
  ["a regional price in another country", choices[1], { selection: "ppp", country: "US" }],
])("back from sign-in with %s, the usual price has a button", async (_, choice, now) => {
  if (!choice) throw new Error("Missing choice");
  mocks.user.mockResolvedValue({ id: "buyer", email: "buyer@example.invalid" });
  const back = PLAN + "&resume=1" + KEPT;
  choose(choice);
  expect(await leaves(back + choice.suffix)).toBe("");
  choose(now);
  expect(await leaves(back + choice.suffix)).toBe(back);
  expect(await leaves(back)).toBe("");
  const data = fields(await pricing(back));
  expect(data.get("quotedCents")).toBe(now.selection === "sale" ? "1375" : "2500");
  // Someone who only opens such a link still reads that it doesn't apply.
  expect(await leaves(PLAN + KEPT + choice.suffix)).toBe("");
  expect(fields(await pricing(PLAN + KEPT + choice.suffix)).has("quotedCents")).toBe(false);
  // No price can be read at all: nowhere to send them, so not round in circles.
  mocks.offers.mockRejectedValue(new Error("database unavailable"));
  expect(await leaves(back)).toBe("");
});

it("drops the regional price in a country without one", async () => {
  const [, choice] = choices;
  if (!choice) throw new Error("Missing choice");
  choose(choice);
  const data = signedIn(choice);
  const posted = new FormData();
  posted.set("plan", "monthly");
  posted.set("keptDiscount", "ppp");
  const buyer = { id: "buyer", email: "buyer@example.invalid", access: { granted: false } };
  const landings = async () => {
    const guests = [
      await destination(startNativeSignup(data)),
      await destination(continueNativeSignupCheckout(posted)),
    ];
    mocks.user.mockResolvedValue(buyer);
    const member = await destination(startSubscriptionCheckout(data));
    mocks.user.mockResolvedValue(null);
    return [...guests, member].map((address) => address.replace(/&error=.*/, ""));
  };
  data.set("quotedCents", "1");
  expect(await landings()).toEqual([PLAN + KEPT, PLAN, PLAN + KEPT].map((to) => to + "&ppp=1"));
  choose({ ...choice, country: "US" });
  expect(await landings()).toEqual([PLAN + KEPT, PLAN, PLAN + KEPT]);
});

it("keeps the coupon of the emailed link, whatever its address says", async () => {
  choose({ selection: "coupon:CODE", country: "US" });
  onSale("coupon:CODE", "coupon:SMALLER");
  const offer = displayDiscount({ coupon: "CODE" }, "monthly", "US", rows("coupon:CODE"));
  if (!offer || offer === "unavailable") throw new Error("Missing offer");
  mocks.quote.mockResolvedValue({ ...offer, interval: "monthly" });
  const html = await emailed("/signup/checkout?t=with-offer&plan=monthly&coupon=SMALLER");
  expect(html).toContain("$13.75");
  expect(fields(html).get("keptDiscount")).toBe("coupon:CODE");
});

it.each(choices)("a signed-out buyer keeps $selection wherever they land", async (choice) => {
  choose(choice);
  const { suffix } = choice;
  const start = (change: (data: FormData) => void = () => {}) => {
    const data = guest(choice);
    change(data);
    return destination(startNativeSignup(data));
  };
  const wrong = await start((data) => data.set("email", "nobody"));
  expect(wrong).toBe(PLAN + KEPT + suffix + "&error=invalid-email");
  expect(await pricing(wrong)).toContain("$13.75");
  // The price changed since they saw it, so they see the new one.
  expect(await start((data) => data.set("quotedCents", "1"))).toBe(
    PLAN + KEPT + suffix + "&error=offer-changed",
  );
  // They came back from Stripe, or an old link failed.
  const cancelled = await pricing(PLAN + "&cancelled=1" + KEPT + suffix);
  expect(link(cancelled, "Back to pricing")).toBe(PLAN + KEPT + suffix);
  const spent = await emailed("/signup/checkout?expired=1&plan=monthly" + KEPT + suffix);
  expect(link(spent, "Back to pricing")).toBe(PLAN + KEPT + suffix);
  // From sign-in to the plans, with and without a lesson.
  const plans = async (callbackUrl: string) =>
    link(
      await markup(<LoginPage searchParams={Promise.resolve({ callbackUrl })} />),
      "See membership plans",
    );
  expect(await plans(PLAN + KEPT + suffix)).toBe(PLAN + KEPT + suffix);
  expect(await plans(PLAN + "&resume=1" + suffix)).toBe(PLAN + suffix);
  expect(await plans(LESSON)).toBe("/pricing?checkout=individual" + KEPT);
  // While sign-up is off, sign-in keeps it as well.
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
  expect(await start()).toBe("/login?callbackUrl=" + encodeURIComponent(PLAN + KEPT + suffix));

  // It ended meanwhile, so nobody is led to a page without a button.
  vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
  const data = guest(choice);
  onSale();
  const ended = await destination(startNativeSignup(data));
  expect(ended).toBe(PLAN + KEPT + "&error=offer-changed");
  expect(await pricing(ended)).toContain('id="native-signup-email"');
  expect(link(await pricing(PLAN + "&cancelled=1" + suffix), "Back to pricing")).toBe(PLAN);
  expect(
    link(await emailed("/signup/checkout?expired=1&plan=monthly" + suffix), "Back to pricing"),
  ).toBe(PLAN);
  expect(await plans(PLAN + KEPT + suffix)).toBe("/pricing?checkout=individual" + KEPT);
  expect(await plans(PLAN + suffix)).toBe("/pricing");
});

it.each(choices)("the emailed link's own offer goes along: $selection", async (choice) => {
  choose(choice);
  const offer = displayDiscount(choice.query, "monthly", choice.country, rows(choice.selection));
  if (!offer || offer === "unavailable") throw new Error("Missing offer");
  const { selection, key, total } = offer;
  mocks.quote.mockResolvedValue({ selection, key, total, interval: "monthly" });
  const address = "/signup/checkout?t=with-offer&plan=monthly" + choice.suffix + KEPT;
  const data = fields(await emailed(address));
  expect(data.get("quotedCents")).toBe(String(total));
  // The price comes from the link alone, so the form names no offer to pay for.
  expect(data.has("discountSelection")).toBe(false);
  expect(data.has("discountKey")).toBe(false);
  data.delete("priceId");
  expect(await destination(continueNativeSignupCheckout(data))).toBe(
    PLAN + KEPT + choice.suffix + "&error=invalid-product",
  );
  onSale();
  expect(await destination(continueNativeSignupCheckout(data))).toBe(
    PLAN + KEPT + "&error=invalid-product",
  );
  // The page itself: this offer ended, or it costs something else by now.
  expect(await leaves(address)).toBe(PLAN + KEPT + "&error=offer-changed");
  choose(choice);
  mocks.quote.mockResolvedValue({ selection, key, total: 1, interval: "monthly" });
  expect(await leaves(address)).toBe(PLAN + KEPT + choice.suffix + "&error=offer-changed");
});

it.each(choices)("back from Stripe, a signed-in buyer still has $selection", async (choice) => {
  choose(choice);
  mocks.user.mockResolvedValue({ id: "buyer", email: "buyer@example.invalid" });
  const back = PLAN + "&cancelled=1" + choice.suffix + KEPT;
  const data = fields(await pricing(back));
  expect(data.get("discountSelection")).toBe(choice.selection);
  expect(data.get("quotedCents")).toBe("1375");
  // It ended while they were there: the usual price, and a button.
  onSale();
  const ended = await pricing(back);
  expect(fields(ended).get("quotedCents")).toBe("2500");
  expect(fields(ended).has("discountSelection")).toBe(false);
  expect(ended).not.toContain("This discount is unavailable");
  // Someone who opens a link with it reads that it doesn't apply, as before.
  const opened = await pricing(PLAN + choice.suffix);
  expect(opened).toContain("This discount is unavailable for this plan.");
  expect(fields(opened).has("quotedCents")).toBe(false);
});

it.each(choices)("back from Stripe, a signed-out buyer still has $selection", async (choice) => {
  choose(choice);
  const address = PLAN + "&cancelled=1" + choice.suffix + KEPT;
  const next = async () => {
    const html = await pricing(address);
    // They have a page open at Stripe already, so the plans are one step away.
    expect(html).toContain("Checkout cancelled.");
    expect(html).not.toContain("This discount is unavailable");
    const back = link(html, "Back to pricing") ?? "";
    return [back, await pricing(back)] as const;
  };
  const [back, plans] = await next();
  expect(back).toBe(PLAN + KEPT + choice.suffix);
  expect(plans).toContain("$13.75");
  expect(plans).toContain('id="native-signup-email"');
  // It ended while they were there: the usual price, and the email form.
  onSale();
  const [ended, usual] = await next();
  expect(ended).toBe(PLAN + KEPT);
  expect(usual).toContain("$25");
  expect(usual).toContain('id="native-signup-email"');
  expect(usual).not.toContain("This discount is unavailable");
});

it("keeps one discount that a person chose, and nothing made up", async () => {
  const [choice] = choices;
  if (!choice) throw new Error("Missing choice");
  choose(choice);
  mocks.user.mockResolvedValue({ id: "buyer", email: "buyer@example.invalid" });
  const failed = async (change: (data: FormData) => void) => {
    const data = signedIn(choice);
    data.delete("returnTo");
    change(data);
    return (await destination(startSubscriptionCheckout(data))).replace(/&error=.*/, "");
  };
  expect(await failed(() => {})).toBe(PLAN + "&coupon=CODE");
  const madeUp = ["coupon:OTHER", "coupon:", "CODE", "ppp", "coupon:CODE&error=", "sale", ""];
  const seen = await Promise.all(
    madeUp.map((selection) => failed((data) => data.set("discountSelection", selection))),
  );
  expect(new Set(seen)).toEqual(new Set([PLAN]));
  expect(await failed((data) => data.append("discountSelection", "ppp"))).toBe(PLAN);
  // For another plan it doesn't hold.
  expect(await failed((data) => data.set("priceId", "egghead-pro-annual"))).toBe(
    "/pricing?checkout=individual&plan=annual",
  );
  // A sale is for everybody: pricing finds it without help.
  const data = signedIn(choice);
  const sale = signedIn(choice);
  sale.set("discountSelection", "sale");
  onSale("sale");
  expect(await destination(startSubscriptionCheckout(sale))).toBe(
    PLAN + KEPT + "&error=checkout-pending",
  );
  // Discounts are switched off.
  onSale("coupon:CODE");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", undefined);
  expect(await destination(startSubscriptionCheckout(data))).toBe(
    PLAN + KEPT + "&error=checkout-pending",
  );
});

it.each(choices)("a failed coupon read never breaks the way with $selection", async (choice) => {
  choose(choice);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const member = signedIn(choice);
  const visitor = guest(choice);
  const posted = new FormData();
  posted.set("plan", "monthly");
  posted.set("keptDiscount", choice.selection);
  mocks.offers.mockRejectedValue(new Error("private database detail"));
  const plans = (callbackUrl: string) =>
    markup(<LoginPage searchParams={Promise.resolve({ callbackUrl })} />);

  // Every page and form still answers, with the choice nobody could check.
  expect(link(await plans(PLAN + choice.suffix), "See membership plans")).toBe(
    PLAN + choice.suffix,
  );
  expect(await destination(startNativeSignup(visitor))).toBe(
    PLAN + KEPT + choice.suffix + "&error=offer-changed",
  );
  expect(await destination(continueNativeSignupCheckout(posted))).toBe(
    PLAN + choice.suffix + "&error=invalid-product",
  );
  const spent = await emailed("/signup/checkout?expired=1&plan=monthly" + choice.suffix);
  expect(link(spent, "Back to pricing")).toBe(PLAN + choice.suffix);
  const cancelled = await pricing(PLAN + "&cancelled=1" + choice.suffix);
  expect(link(cancelled, "Back to pricing")).toBe(PLAN + choice.suffix);
  mocks.user.mockResolvedValue({ id: "buyer", email: "buyer@example.invalid" });
  expect(await destination(startSubscriptionCheckout(member))).toBe(
    PLAN + KEPT + choice.suffix + "&error=checkout-pending",
  );
  // Pricing sells nothing at a price it couldn't check, and a reload finds the offer again.
  const returns = [PLAN + "&resume=1" + choice.suffix, PLAN + "&cancelled=1" + choice.suffix];
  const prices = () =>
    Promise.all(returns.map(async (to) => fields(await pricing(to)).get("quotedCents")));
  expect(await Promise.all(returns.map(leaves))).toEqual(["", ""]);
  expect(await prices()).toEqual([null, null]);
  // The regular price is all it can show, and it says so.
  const unread = await pricing(PLAN + "&resume=1" + choice.suffix);
  expect(unread).toContain("We couldn’t check for discounts just now, so this is the regular");
  expect(unread).not.toContain("This discount is unavailable");
  // Back from the email form: nobody knows whether the offer changed.
  mocks.user.mockResolvedValue(null);
  const refused = await pricing(PLAN + choice.suffix + "&error=offer-changed");
  expect(refused).toContain("We couldn’t check for discounts just now");
  expect(refused).not.toContain("Your offer has changed or expired");
  mocks.user.mockResolvedValue({ id: "buyer", email: "buyer@example.invalid" });
  // Only what could be a coupon goes into the next address.
  expect(keptUnread({ coupon: "x".repeat(64) })).toBe("coupon:" + "x".repeat(64));
  for (const query of [{ coupon: "x".repeat(65) }, { coupon: "a&b" }, { coupon: ["CODE"] }])
    expect(keptUnread(query)).toBeUndefined();
  expect(keptUnread({ coupon: "CODE", ppp: "1" })).toBeUndefined();
  choose(choice);
  expect(await prices()).toEqual(["1375", "1375"]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("private database detail");
  log.mockRestore();
});

it("reads the coupon tables only for someone who asks for a discount", async () => {
  mocks.headers.mockResolvedValue(new Headers({ host: "egghead.io" }));
  await Promise.all(
    [LESSON, PLAN + KEPT, "/pricing?coupon=CODE"].map((callbackUrl) =>
      markup(<LoginPage searchParams={Promise.resolve({ callbackUrl })} />),
    ),
  );
  await emailed("/signup/checkout?expired=1&plan=monthly");
  // An ordinary emailed checkout pays the usual price.
  const usual = new FormData();
  usual.set("plan", "monthly");
  usual.set("priceId", "egghead-pro-monthly");
  usual.set("quotedCents", "2500");
  usual.set("t", "without-offer");
  mocks.click.mockImplementation(async () => ({ kind: "redirect", url: "https://stripe.test/" }));
  expect(await destination(continueNativeSignupCheckout(usual))).toBe("https://stripe.test/");
  expect(mocks.offers).not.toHaveBeenCalled();
});

it.each(choices)("a sales pause answers before reading $selection", async (choice) => {
  choose(choice);
  const visitor = guest(choice);
  const posted = new FormData();
  posted.set("plan", "monthly");
  posted.set("keptDiscount", choice.selection);
  mocks.ready.mockReturnValue(false);
  expect(await destination(startNativeSignup(visitor))).toBe(PLAN + KEPT);
  expect(await destination(continueNativeSignupCheckout(posted))).toBe(PLAN);
  expect(await leaves("/signup/checkout?t=with-offer&plan=monthly" + choice.suffix)).toBe(PLAN);
  expect(mocks.offers).not.toHaveBeenCalled();
});
