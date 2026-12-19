import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkoutSupportReference } from "../../src/subscriptions/alerts";

const reads = vi.hoisted(() => ({
  ready: vi.fn(),
  current: vi.fn(),
  access: vi.fn(),
  retrieve: vi.fn(),
}));
vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: "buyer" }),
}));
vi.mock("../../src/subscriptions/configuration", () => ({
  subscriptionCheckoutReady: reads.ready,
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getMembershipServices: () => ({
    adapter: { getProduct: async () => null },
    configuration: { live: false },
    payments: { stripe: { checkout: { sessions: { retrieve: reads.retrieve } } } },
  }),
}));
vi.mock("../../src/subscriptions/status", () => ({
  getCurrentSubscriptionForUser: reads.current,
  hasCheckoutSeat: reads.access,
}));
vi.mock("../../src/subscriptions/team", () => ({ getOwnedTeamSubscription: async () => null }));
vi.mock("../../src/subscriptions/billing", () => ({
  getMembershipBillingSummary: async () => null,
}));
vi.mock("../../src/app/thanks/subscription/membership-status-refresh", () => ({
  MembershipStatusRefresh: () => <span>Checking access</span>,
}));
import SubscriptionThanksPage from "../../src/app/thanks/subscription/page";

const sessionId = "cs_test_synthetic";
const paidSession = {
  client_reference_id: "buyer",
  subscription: "sub_new",
  metadata: { userId: "buyer", productId: "membership" },
  livemode: false,
  mode: "subscription",
  status: "complete",
  payment_status: "paid",
};
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubEnv("EGGHEAD_FREE_MODE", undefined);
  reads.current.mockResolvedValue({ id: "current" });
  reads.access.mockResolvedValue(false);
  reads.retrieve.mockResolvedValue(paidSession);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function confirmation() {
  const stream = await renderToReadableStream(
    <SubscriptionThanksPage searchParams={Promise.resolve({ session_id: sessionId })} />,
  );
  await stream.allReady;
  return new Response(stream).text();
}

it.each([false, true])(
  "confirmed payment waits for lesson access, row exists %s",
  async (hasRow) => {
    if (!hasRow) reads.current.mockResolvedValue(null);
    const html = await confirmation();
    expect(html).toContain("Checking access");
    expect(html).toContain("You don’t need to pay again.");
    const help = html.match(/href="(mailto:[^"]+)"/)?.[1];
    expect(help).toBe(
      `mailto:support@egghead.io?subject=Membership%20access%20${checkoutSupportReference(sessionId)}`,
    );
    expect(help).not.toContain(sessionId);
    expect(html).not.toContain("Back to pricing");
    expect(html).not.toContain("Welcome to egghead.");
  },
);

it("offers courses once the buyer can play them", async () => {
  reads.access.mockResolvedValue(true);
  const html = await confirmation();
  expect(reads.access).toHaveBeenCalledWith("buyer", "current", "sub_new");
  expect(html).toContain("Browse courses");
  expect(html).not.toContain("Checking access");
  expect(html).not.toContain("mailto:");
});

it("does not confirm another buyer's payment or share its reference", async () => {
  reads.retrieve.mockResolvedValue({ ...paidSession, client_reference_id: "another-buyer" });
  const html = await confirmation();
  expect(html).toContain("We couldn’t confirm your checkout.");
  expect(html).not.toContain(checkoutSupportReference(sessionId));
  expect(html).not.toContain("Welcome to egghead.");
  expect(reads.access).not.toHaveBeenCalled();
});

it("does not suggest another payment when Stripe cannot confirm the session", async () => {
  reads.retrieve.mockRejectedValue(new Error("temporarily unavailable"));
  const html = await confirmation();
  expect(html).toContain("contact Support before starting another checkout");
  expect(html).toContain("mailto:support@egghead.io");
  expect(html).not.toContain("Back to pricing");
  expect(html).not.toContain(checkoutSupportReference(sessionId));
});

it("an unpaid checkout waits for confirmation even if the buyer has another seat", async () => {
  reads.retrieve.mockResolvedValue({ ...paidSession, payment_status: "unpaid" });
  const html = await confirmation();
  expect(html).toContain("Your payment is processing.");
  expect(html).not.toContain("Back to pricing");
  expect(html).not.toContain("Welcome to egghead.");
  expect(reads.access).not.toHaveBeenCalled();
});

it.each([
  { origin: "https://egghead-web.vercel.app", ready: false, href: "/pricing" },
  { origin: "https://egghead-web.vercel.app", ready: true, href: "/pricing?checkout=individual" },
  { origin: "https://egghead.io", ready: true, href: "/pricing" },
])(
  "an expired checkout returns to $href on $origin with sales ready=$ready",
  async ({ origin, ready, href }) => {
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
    reads.ready.mockReturnValue(ready);
    reads.retrieve.mockResolvedValue({
      ...paidSession,
      status: "expired",
      payment_status: "unpaid",
    });
    const html = await confirmation();
    expect(html).toContain("Back to pricing");
    expect(html).toContain(`href="${href}"`);
  },
);
