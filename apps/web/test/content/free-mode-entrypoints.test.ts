import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  currentUser: vi.fn(),
  checkout: vi.fn(),
  writes: vi.fn(),
  localServices: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
  notFound: () => {
    throw new Error("not-found");
  },
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: calls.currentUser }));
vi.mock("../../src/subscriptions/checkout", () => ({ createMembershipCheckout: calls.checkout }));
vi.mock("../../src/subscriptions/status", () => ({ getCurrentSubscriptionForUser: vi.fn() }));
vi.mock("../../src/subscriptions/team", () => ({ getOwnedTeamSubscription: vi.fn() }));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: vi.fn(),
  membershipPrices: vi.fn(),
}));
vi.mock("../../src/app/pricing/subscription-options", () => ({ SubscriptionOptions: vi.fn() }));
vi.mock("@coursebuilder/commerce/resolve-checkout-price", () => ({
  resolveCheckoutPrice: vi.fn(),
}));
vi.mock("../../src/db/adapter", () => ({ getCourseBuilderAdapter: vi.fn() }));
vi.mock("../../src/db/local-docker", () => ({
  assertCommerceWritesAllowed: calls.writes,
  getEggheadRuntime: vi.fn(),
}));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({ getSiteUrl: vi.fn() }));
vi.mock("../../src/workshops/catalog", () => ({
  getPublishedWorkshop: vi.fn(),
  getWorkshopOffer: vi.fn(),
}));
vi.mock("../../src/workshops/payments", () => ({
  getWorkshopPayments: vi.fn(),
  workshopCheckoutOrigin: vi.fn(),
}));
vi.mock("../../src/local-membership/catalog", () => ({
  getLocalMembership: vi.fn(),
  getLocalMembershipServices: calls.localServices,
  LOCAL_MEMBERSHIP_ID: "synthetic",
  LOCAL_MEMBERSHIP_PATH: "/local/membership",
  syncLocalMembership: vi.fn(),
}));

import PricingPage from "../../src/app/pricing/page";
import SubscriptionThanksPage from "../../src/app/thanks/subscription/page";
import WorkshopThanksPage from "../../src/app/workshops/[id]/thanks/page";
import { startSubscriptionCheckout } from "../../src/app/pricing/actions";
import {
  checkoutMembership,
  saveMembershipOffers,
  refreshMembershipPrices,
} from "../../src/app/local/membership/actions";
import { startWorkshopCheckout } from "../../src/workshops/checkout";
import { freeModeLessonAccess, isEggheadFreeMode } from "../../src/free-mode";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it("only the exact flag value 1 enables free mode and never admits draft/retired content", () => {
  for (const value of [undefined, "", "0", "true", "1"]) {
    vi.stubEnv("EGGHEAD_FREE_MODE", value);
    expect(isEggheadFreeMode()).toBe(value === "1");
    expect(freeModeLessonAccess("published")).toBe(value === "1");
    expect(freeModeLessonAccess(null)).toBe(value === "1");
    expect(freeModeLessonAccess("draft")).toBe(false);
    expect(freeModeLessonAccess("retired")).toBe(false);
  }
});

it("pricing redirects before rendering membership or checkout UI", () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", "1");
  expect(() => PricingPage({ searchParams: Promise.resolve({}) })).toThrow("redirect:/courses");
});

for (const entry of [
  startSubscriptionCheckout,
  startWorkshopCheckout,
  checkoutMembership,
  saveMembershipOffers,
]) {
  it(`${entry.name} redirects before identity, local services or commerce in free mode`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", "1");
    await expect(entry(new FormData())).rejects.toThrow("redirect:/courses");
    expect(calls.currentUser).not.toHaveBeenCalled();
    expect(calls.checkout).not.toHaveBeenCalled();
    expect(calls.writes).not.toHaveBeenCalled();
    expect(calls.localServices).not.toHaveBeenCalled();
  });
}

it("stale checkout thanks links redirect before session or product-price reads", () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", "1");
  expect(() => SubscriptionThanksPage({ searchParams: Promise.resolve({}) })).toThrow(
    "redirect:/courses",
  );
  expect(() =>
    WorkshopThanksPage({
      params: Promise.resolve({ id: "synthetic" }),
      searchParams: Promise.resolve({}),
    }),
  ).toThrow("redirect:/courses");
  expect(calls.currentUser).not.toHaveBeenCalled();
  expect(calls.localServices).not.toHaveBeenCalled();
});

it("local price refresh redirects before local services in free mode", async () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", "1");
  await expect(refreshMembershipPrices()).rejects.toThrow("redirect:/courses");
  expect(calls.localServices).not.toHaveBeenCalled();
});

it("subscription checkout retains the existing sign-in gate with the flag off", async () => {
  calls.currentUser.mockResolvedValue(null);
  await expect(startSubscriptionCheckout(new FormData())).rejects.toThrow(
    "redirect:/login?callbackUrl=%2Fpricing%3Fcheckout%3Dindividual%26resume%3D1",
  );
  expect(calls.currentUser).toHaveBeenCalledOnce();
  expect(calls.checkout).not.toHaveBeenCalled();
});

it.each([undefined, "0", "1"])(
  "refuses direct pilot submissions when sales are unavailable (%s)",
  async (flag) => {
    vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", flag);
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined);
    const form = new FormData();
    form.set("checkout", "individual");
    form.set("productId", "egghead-pro");
    form.set("priceId", "egghead-pro-annual");
    form.set("quantity", "1");
    form.set("quotedCents", "15000");
    await expect(startSubscriptionCheckout(form)).rejects.toThrow(
      "redirect:/pricing?checkout=individual",
    );
    expect(calls.currentUser).not.toHaveBeenCalled();
    expect(calls.writes).not.toHaveBeenCalled();
    expect(calls.checkout).not.toHaveBeenCalled();
  },
);
