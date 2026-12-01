import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({
  products: vi.fn(async () => []),
  user: vi.fn(async () => null),
}));
vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: reads.user }));
vi.mock("../../src/subscriptions/catalog", () => ({
  getActiveMembershipProducts: reads.products,
  membershipPrices: vi.fn(),
}));
vi.mock("../../src/subscriptions/status", () => ({ getCurrentSubscriptionForUser: vi.fn() }));
vi.mock("../../src/subscriptions/team", () => ({ getOwnedTeamSubscription: vi.fn() }));
vi.mock("../../src/subscriptions/billing", () => ({ membershipIntervalLabel: vi.fn() }));
vi.mock("../../src/app/pricing/subscription-options", () => ({
  SubscriptionOptions: () => <div>Subscription options</div>,
}));
import PricingPage from "../../src/app/pricing/page";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_RUNTIME", "beta");
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([undefined, "0", "true", "1"])(
  "closed pricing offers sign-in only with auth flag enabled: %s",
  async (flag) => {
    vi.stubEnv("EGGHEAD_AUTH_ENABLED", flag);
    const stream = await renderToReadableStream(<PricingPage searchParams={Promise.resolve({})} />);
    await stream.allReady;
    const html = await new Response(stream).text();
    expect(html).toContain("New memberships are closed.");
    if (flag === "1") {
      expect(html).toContain("Existing members can sign in.");
      expect(html).toContain('href="/login"');
    } else {
      expect(html).not.toContain("Existing members can sign in.");
      expect(html).not.toContain('href="/login"');
    }
    expect(html).not.toMatch(
      /Learn without the paywalls|billing schedule|Stripe|Subscription options|check back soon/,
    );
    expect(reads.products).not.toHaveBeenCalled();
    expect(reads.user).not.toHaveBeenCalled();
  },
);

it("retains the existing free-mode pricing redirect", () => {
  vi.stubEnv("EGGHEAD_FREE_MODE", "1");
  expect(() => PricingPage({ searchParams: Promise.resolve({}) })).toThrow("redirect:/courses");
});
