import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ERASURE_SENTINEL_USER_ID } from "@egghead/core/erasure-sentinel";
import { displayDiscount } from "../../src/subscriptions/discount-pricing";
import { startSubscriptionCheckout } from "../../src/app/pricing/actions";

// Exercise the signed-in action, buyer gates and overlapping billing decision.
// Keep both checkout transports observable even when a gate regresses.
const ports = vi.hoisted(() => ({
  user: vi.fn(),
  account: vi.fn(),
  suppressed: vi.fn(),
  subscription: vi.fn(),
  covered: vi.fn(),
  list: vi.fn(),
  search: vi.fn(),
  history: vi.fn(),
  builder: vi.fn(),
  session: vi.fn(),
  organization: vi.fn(),
  oldSite: vi.fn(),
  unlinked: vi.fn(),
}));
vi.mock("../../src/subscriptions/imported-billing", () => ({ paysOnOldSite: ports.oldSite }));
vi.mock("../../src/subscriptions/lapsed-returner", async (original) => ({
  ...(await original<object>()),
  unlinkedBuyerRefusal: ports.unlinked,
}));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: vi.fn(),
  getMembershipSqlClient: vi.fn(),
}));
const discountRows = vi.hoisted(() => ({ current: [] as unknown[] }));
vi.mock("../../src/subscriptions/discount-catalog", () => ({
  loadDiscounts: async () => discountRows.current,
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error("redirect:" + path);
  },
}));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      host: "egghead.io",
      origin: "https://egghead.io",
    }),
}));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: ports.user }));
vi.mock("../../src/subscriptions/configuration", async (original) => ({
  ...(await original<object>()),
  subscriptionCheckoutReady: () => true,
}));
vi.mock("../../src/subscriptions/write-policy", () => ({
  assertMembershipWritesAllowed: () => {},
}));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: ports.account }) }) }),
  }),
}));
vi.mock("../../src/access/erasure-suppression", () => ({
  runtimeSuppressionCheck: () => ports.suppressed,
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: ports.subscription,
  hasLibraryAccess: ports.covered,
}));
vi.mock("../../src/signup/native-signup-runtime", () => ({
  buyerHasHeldPayment: async () => false,
}));
vi.mock("../../src/subscriptions/personal-organization", () => ({
  ensurePersonalOrganization: ports.organization,
}));
vi.mock("../../src/subscriptions/builder-payments", () => ({
  builderCheckout: ports.builder,
  teamCheckoutEnabled: () => false,
}));
vi.mock("../../src/subscriptions/volume-price", () => ({
  resolveProPrice: async () => ({
    merchantProduct: { merchantAccountId: "merchant" },
  }),
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProduct: async () => ({ prices: [{ id: "egghead-pro-monthly" }] }),
  getMembershipServices: () => ({
    configuration: { live: true },
    db: { query: { merchantCustomer: { findFirst: async () => null } } },
    payments: {
      stripe: {
        customers: { list: ports.list, search: ports.search },
        subscriptions: { list: ports.history },
        checkout: { sessions: { create: ports.session } },
      },
    },
  }),
}));
const buyer = { id: "buyer", email: "buyer@example.test" };
const verified = { email: buyer.email, verified: new Date(), railsUserId: 42 };
const row = {
  selection: "coupon:SAVE",
  interval: "monthly",
  coupon: "synthetic",
  duration: { kind: "once" },
  expiresAt: null,
  amount: { amountOffCents: 999 },
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "1");
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  discountRows.current = [row];
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  ports.user.mockResolvedValue(buyer);
  ports.account.mockResolvedValue([verified]);
  ports.suppressed.mockResolvedValue(false);
  ports.subscription.mockResolvedValue(null);
  ports.covered.mockResolvedValue(false);
  ports.oldSite.mockResolvedValue(false);
  ports.list.mockResolvedValue({ data: [{ id: "prior" }], has_more: false });
  ports.search.mockResolvedValue({ data: [], has_more: false });
  ports.history.mockResolvedValue({ data: [], has_more: false });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
async function refused(destination: string) {
  const quote = displayDiscount({ coupon: "SAVE" }, "monthly", "US", discountRows.current);
  if (!quote || quote === "unavailable") throw new Error("Expected an active discount");
  const form = new FormData();
  for (const [name, value] of Object.entries({
    checkout: "individual",
    productId: "egghead-pro",
    priceId: "egghead-pro-monthly",
    quantity: "1",
    discountSelection: quote.selection,
    discountKey: quote.key,
    quotedCents: String(quote.total),
  }))
    form.set(name, value);
  await expect(startSubscriptionCheckout(form)).rejects.toThrow(
    new Error("redirect:" + destination),
  );
  expect(ports.organization).not.toHaveBeenCalled();
  expect(ports.builder).not.toHaveBeenCalled();
  expect(ports.session).not.toHaveBeenCalled();
}
it("routes current subscribers to the page that knows their subscription", async () => {
  ports.subscription.mockResolvedValue({ id: "existing" });
  await refused("/pricing?checkout=individual&plan=monthly&coupon=SAVE");
});
it("routes imported access to courses", async () => {
  ports.covered.mockResolvedValue(true);
  await refused("/courses");
});
it("stops suppressed accounts before billing lookup", async () => {
  ports.suppressed.mockResolvedValue(true);
  await refused("/checkout/support");
  expect(ports.account).not.toHaveBeenCalled();
});
it("parks the erased identity before a suppression lookup", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  ports.user.mockResolvedValue({ ...buyer, id: ERASURE_SENTINEL_USER_ID });
  await refused("/checkout/support");
  expect(ports.suppressed).not.toHaveBeenCalled();
});
it.each([
  ["unverified", [{ ...verified, verified: null }]],
  ["changed email", [{ ...verified, email: "changed@example.test" }]],
  ["missing account", []],
] as const)("holds %s buyers for support", async (_label, accounts) => {
  ports.account.mockResolvedValue(accounts);
  await refused("/checkout/support");
  expect(ports.list).not.toHaveBeenCalled();
});
const billing = "/pricing?checkout=individual&plan=monthly&coupon=SAVE&error=billing-elsewhere";
it("asks about unimported buyers by address, and about no one else", async () => {
  // Past the account checks, the unread customer history refuses the sale.
  ports.list.mockResolvedValue({ has_more: true, data: [] });
  await refused(billing);
  expect(ports.unlinked).not.toHaveBeenCalled();
  expect(ports.list).toHaveBeenCalledOnce();
  ports.account.mockResolvedValue([{ ...verified, railsUserId: null }]);
  ports.unlinked.mockResolvedValue("live_rails_subscription");
  await refused(billing);
  expect(ports.unlinked.mock.lastCall?.[0]).toBe(buyer.email);
  expect(ports.list).toHaveBeenCalledOnce();
  ports.unlinked.mockResolvedValue(null);
  await refused(billing);
  expect(ports.list).toHaveBeenCalledTimes(2);
});
it.each(["active", "past_due", "canceled"])(
  "keeps %s Rails billing out of a second checkout",
  async (status) => {
    ports.history.mockResolvedValue({
      has_more: false,
      data: [
        {
          status,
          metadata: { site: "egghead.io" },
          items: { has_more: false, data: [{}] },
        },
      ],
    });
    await refused(billing);
    expect(ports.history).toHaveBeenCalledWith({ customer: "prior", status: "all", limit: 100 });
  },
);
it("keeps out someone the old site bills, whatever address Stripe has for them", async () => {
  ports.oldSite.mockResolvedValue(true);
  await refused(billing);
  expect(ports.oldSite).toHaveBeenCalledExactlyOnceWith(buyer.id);
  // Stripe isn't searched by address: that finds nothing here.
  expect(ports.list).not.toHaveBeenCalled();
});
it("asks them to try again when the old site's plans can't be read", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  ports.oldSite.mockRejectedValue(new Error("payer@example.invalid"));
  await refused("/pricing?checkout=individual&plan=monthly&coupon=SAVE&error=checkout-retry");
  expect(log.mock.calls).toEqual([["[billing] Old-site plan was not read", "other"]]);
});
it("doesn't look for an old plan once access already decides", async () => {
  ports.covered.mockResolvedValue(true);
  await refused("/courses");
  expect(ports.oldSite).not.toHaveBeenCalled();
});
it.each(["list", "search", "history"] as const)("refuses incomplete %s results", async (port) => {
  ports[port].mockResolvedValue({ has_more: true, data: [] });
  await refused(billing);
  expect(ports[port]).toHaveBeenCalledOnce();
});
