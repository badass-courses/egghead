import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ access: vi.fn(), current: vi.fn(), owned: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error("redirect:" + path);
  },
}));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "member" }),
}));
vi.mock("../../src/coursebuilder/auth-capability", () => ({ isAuthEnabled: () => true }));
vi.mock("../../src/subscriptions/request-checkout", () => ({
  subscriptionCheckoutAtRequest: async () => true,
}));
vi.mock("../../src/subscriptions/production", () => ({ productionWriterRequested: () => true }));
vi.mock("../../src/subscriptions/write-policy", () => ({ membershipWritesAllowed: () => true }));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: mocks.current,
  hasLibraryAccess: mocks.access,
}));
vi.mock("../../src/access/evaluate", () => ({
  evaluateContentAccessForUser: async () => ({
    granted: await mocks.access(),
    entitlementTypes: [],
  }),
}));
vi.mock("../../src/app/profile/actions", () => ({ manageMembership: vi.fn() }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamMembershipForUser: async () => null,
  getOwnedTeamSubscription: mocks.owned,
}));
vi.mock("../../src/subscriptions/team-review", () => ({
  teamCountry: () => "",
  teamEntryReady: () => true,
  teamRates: () => ({ interval: "annual" }),
}));
vi.mock("../../src/subscriptions/billing", () => ({
  getMemberBilling: async () => null,
  membershipIntervalLabel: (interval: string) => interval,
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: async () => [
    {
      id: "egghead-pro",
      name: "Pro",
      fields: {},
      price: { id: "egghead-pro-annual" },
      prices: [
        {
          id: "egghead-pro-annual",
          productId: "egghead-pro",
          status: 1,
          unitAmount: 150,
          fields: {
            offer: { offered: true },
            stripe: {
              active: true,
              supported: false,
              type: "recurring",
              currency: "usd",
              unitAmountMinor: null,
              recurring: { interval: "year", intervalCount: 1 },
            },
          },
        },
      ],
    },
  ],
  membershipPrices: (product: { prices: unknown[] }) => product.prices,
}));
import PricingPage from "../../src/app/pricing/page";

const PROBLEM = "Your membership has a payment problem.";
const ACCESS = "Your account already has access.";
const PLANS = 'aria-label="Subscription options"';
const TO_PROFILE = /<a [^>]*href="\/profile"[^>]*>Check your membership<\/a>/;

async function page(query: Record<string, string | string[]> = {}) {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(
    PricingPage({ searchParams: Promise.resolve(query) }),
    { onError: (error) => void errors.push(error) },
  );
  await stream.allReady;
  const html = (await new Response(stream).text()).replaceAll("<!-- -->", "");
  // A render that fell back to the loading state proves nothing.
  expect(errors).toEqual([]);
  expect(html).toContain(">Membership</h1>");
  return html;
}

/** Nothing here may lead to paying a second time. */
function expectNoSale(html: string) {
  expect(html).not.toContain(PLANS);
  expect(html).not.toContain('name="priceId"');
  expect(html).not.toContain('aria-label="Membership type"');
}

function expectProblem(html: string) {
  expect(html).toContain(PROBLEM);
  expect(html).toMatch(TO_PROFILE);
  expect(html).not.toContain(ACCESS);
  expect(html).not.toContain("Browse courses");
  expectNoSale(html);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  mocks.access.mockResolvedValue(false);
  mocks.current.mockResolvedValue(null);
  mocks.owned.mockResolvedValue(null);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("offers the plans to a member without any subscription", async () => {
  const html = await page();
  expect(html).toContain(PLANS);
  expect(html).not.toContain(PROBLEM);
});

it.each([
  ["plain", {}],
  ["the individual plans", { checkout: "individual", plan: "annual" }],
  ["the team plans", { checkout: "team" }],
  ["back from a cancelled checkout", { cancelled: "1" }],
])("payment failed and access gone: names the problem and the way on (%s)", async (_how, query) => {
  mocks.current.mockResolvedValue({ id: "own", status: "past_due" });
  expectProblem(await page(query));
});

const notice = (html: string) => /<output[^>]*>([^<]*)<\/output>/.exec(html)?.[1];

it.each([
  ["checkout-retry"],
  ["checkout-pending"],
  ["missing-email"],
  ["checkout"],
  [["checkout", "checkout-retry"]],
])("tells nobody with a payment problem to try checkout again (%j)", async (code) => {
  mocks.current.mockResolvedValue({ id: "own", status: "past_due" });
  const pages = await Promise.all(
    [{}, { checkout: "individual" }, { checkout: "team" }].map((query) =>
      page({ ...query, error: code }),
    ),
  );
  for (const html of pages) {
    expectProblem(html);
    expect(notice(html)).toBeUndefined();
  }
  // Somebody without a subscription still reads it.
  mocks.current.mockResolvedValue(null);
  expect(notice(await page({ error: code }))).toBeDefined();
});

it.each([["billing-elsewhere"], [["checkout", "billing-elsewhere"]]])(
  "still warns about paying again beside a payment problem (%j)",
  async (code) => {
    mocks.current.mockResolvedValue({ id: "own", status: "past_due" });
    const html = await page({ error: code });
    expectProblem(html);
    expect(notice(html)).toBe(
      "You may already have an egghead subscription. Check your membership or contact support before paying again.",
    );
  },
);

it("only says that checkout was cancelled, with no plan to choose", async () => {
  mocks.current.mockResolvedValue({ id: "own", status: "past_due" });
  const pages = await Promise.all(
    [{}, { checkout: "team" }, { error: "checkout-retry" }].map((query) =>
      page({ ...query, cancelled: "1" }),
    ),
  );
  expect(pages.map(notice)).toEqual(Array(3).fill("Checkout cancelled."));
});

it("says the same to the owner of a team, with no way to more seats", async () => {
  const team = { id: "team", status: "past_due", capacityReviewRequired: false };
  mocks.current.mockResolvedValue(team);
  mocks.owned.mockResolvedValue(team);
  const html = await page();
  expectProblem(html);
  expect(html).not.toContain('href="/team"');
});

it("a failed payment while access goes on, by this plan or a gift or lifetime, says access", async () => {
  mocks.current.mockResolvedValue({ id: "own", status: "past_due" });
  mocks.access.mockResolvedValue(true);
  const html = await page();
  expect(html).toContain(ACCESS);
  expect(html).not.toContain(PROBLEM);
  expectNoSale(html);
});

it.each(["active", "trialing"])("a plan that is %s has no payment problem", async (status) => {
  mocks.current.mockResolvedValue({ id: "own", status });
  const html = await page();
  expect(html).toContain(ACCESS);
  expect(html).not.toContain(PROBLEM);
  expectNoSale(html);
});

it("a team with more members than seats is still asked to choose first", async () => {
  const team = { id: "team", status: "past_due", capacityReviewRequired: true };
  mocks.current.mockResolvedValue(team);
  mocks.owned.mockResolvedValue(team);
  const html = await page();
  expect(html).toContain("Choose who keeps a seat");
  expect(html).not.toContain(PROBLEM);
  expectNoSale(html);
});
