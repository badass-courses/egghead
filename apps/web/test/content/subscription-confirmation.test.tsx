import { invalidReturns } from "./invalid-returns";
import { safeCallbackPath } from "../../src/server/auth-callback-path";
import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkoutSupportReference } from "../../src/subscriptions/alerts";

const reads = vi.hoisted(() => ({
  user: vi.fn(),
  ready: vi.fn(),
  current: vi.fn(),
  access: vi.fn(),
  retrieve: vi.fn(),
}));
vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: reads.user,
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

const lesson = "/lessons/intro~123";
const sessionId = "cs_test_synthetic";
const paidSession = {
  id: sessionId,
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
  reads.user.mockResolvedValue({ id: "buyer" });
  reads.current.mockResolvedValue({ id: "current" });
  reads.access.mockResolvedValue(false);
  reads.retrieve.mockResolvedValue(paidSession);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function confirmation(query: Record<string, string | string[]> = {}) {
  const stream = await renderToReadableStream(
    <SubscriptionThanksPage searchParams={Promise.resolve({ session_id: sessionId, ...query })} />,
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
  const html = await confirmation({ returnTo: lesson });
  expect(html).not.toContain('href="' + lesson + '"');
  expect(html).toContain("contact Support before starting another checkout");
  expect(html).toContain("mailto:support@egghead.io");
  expect(html).not.toContain("Back to pricing");
  expect(html).not.toContain(checkoutSupportReference(sessionId));
});

it("an unpaid checkout waits for confirmation even if the buyer has another seat", async () => {
  reads.retrieve.mockResolvedValue({ ...paidSession, payment_status: "unpaid" });
  const html = await confirmation({ returnTo: lesson });
  expect(html).not.toContain('href="' + lesson + '"');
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

it("does not confirm a pending purchase with the buyer's older active seat", async () => {
  const older = { id: "older", stripeSubscriptionId: "sub_older", status: "active" };
  reads.current.mockResolvedValue(older);
  reads.access.mockImplementation(
    async (userId: string, localId: string, purchasedId: string) =>
      userId === "buyer" && localId === older.id && purchasedId === older.stripeSubscriptionId,
  );
  const html = await confirmation({ returnTo: lesson });
  expect(reads.access).toHaveBeenCalledExactlyOnceWith("buyer", older.id, paidSession.subscription);
  expect(html).toContain("Checking access");
  expect(html).toContain("You don’t need to pay again.");
  expect(html).not.toMatch(/Welcome to egghead|Back to lesson|Browse courses/);
  expect(html).not.toContain('href="' + lesson + '"');
});

it("keeps invoice refresh on the same return and offers the lesson only after the purchased seat is active", async () => {
  const query = { returnTo: lesson };
  const waiting = await confirmation(query);
  expect(waiting).toContain("Checking access");
  expect(waiting).not.toContain('href="' + lesson + '"');
  expect(waiting).toContain(
    'href="/thanks/subscription?session_id=' + sessionId + '&amp;returnTo=%2Flessons%2Fintro~123"',
  );
  reads.access.mockResolvedValue(true);
  const active = await confirmation(query);
  expect(active).toContain('href="' + lesson + '"');
  expect(active).toContain("Back to lesson");
  expect(active).not.toContain("Browse courses");
});

it("keeps the lesson on an expired apex checkout while sales are open", async () => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
  reads.ready.mockReturnValue(true);
  reads.retrieve.mockResolvedValue({ ...paidSession, status: "expired", payment_status: "unpaid" });
  expect(await confirmation({ returnTo: lesson })).toContain(
    'href="/pricing?checkout=individual&amp;returnTo=%2Flessons%2Fintro~123"',
  );
});

it.each(invalidReturns)(
  "falls back to courses for invalid return %# even with an active seat",
  async (value) => {
    reads.access.mockResolvedValue(true);
    const html = await confirmation({ returnTo: value, next: value, callbackUrl: value });
    expect(html).toContain('href="/courses"');
    expect(html).not.toContain("returnTo=");
    expect(html).not.toContain("Back to lesson");
  },
);

it.each([true, false])(
  "a retry carries the lesson only when pilot checkout is ready (%s)",
  async (ready) => {
    vi.stubEnv("EGGHEAD_RUNTIME", "production");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead-web.vercel.app");
    reads.ready.mockReturnValue(ready);
    reads.retrieve.mockResolvedValue({
      ...paidSession,
      status: "expired",
      payment_status: "unpaid",
    });
    const html = await confirmation({ returnTo: lesson });
    expect(html).toContain(
      ready
        ? 'href="/pricing?checkout=individual&amp;returnTo=%2Flessons%2Fintro~123"'
        : 'href="/pricing"',
    );
  },
);

it.each([
  { id: "cs_test_other" },
  { metadata: { ...paidSession.metadata, userId: "other" } },
  { livemode: true },
])("does not expose a receipt or a lesson for mismatched session evidence %#", async (patch) => {
  reads.retrieve.mockResolvedValue({
    ...paidSession,
    invoice: { number: "private-invoice" },
    ...patch,
  });
  reads.access.mockResolvedValue(true);
  const html = await confirmation({ returnTo: lesson });
  expect(html).toContain("We couldn’t confirm your checkout.");
  expect(html).not.toContain("private-invoice");
  expect(html).not.toContain("Support reference");
  expect(html).not.toContain(lesson);
  expect(reads.access).not.toHaveBeenCalled();
});

it("rejects duplicate session identifiers without falling back to another subscription", async () => {
  const html = await confirmation({ session_id: [sessionId, sessionId], returnTo: lesson });
  expect(html).not.toContain("Welcome to egghead.");
  expect(html).not.toContain(lesson);
  expect(reads.retrieve).not.toHaveBeenCalled();
});

it.each([false, true])(
  "isolates the buyer's receipt from another signed-in account (team %s)",
  async (team) => {
    reads.user.mockResolvedValue({ id: "other" });
    reads.access.mockResolvedValue(true);
    reads.retrieve.mockResolvedValue({
      ...paidSession,
      metadata: { ...paidSession.metadata, ...(team ? { egghead_team: "team-volume-v1" } : {}) },
      invoice: { number: "private-invoice" },
    });
    const html = await confirmation({ returnTo: lesson });
    expect(html).toContain("We couldn’t confirm your checkout.");
    expect(html).not.toMatch(
      /private-invoice|Your team is ready|Welcome to egghead|Support reference|Back to lesson/,
    );
    expect(html).not.toContain(checkoutSupportReference(sessionId));
    expect(reads.access).not.toHaveBeenCalled();
  },
);

it("requires login before looking up an individual or team checkout and preserves only the validated callback", async () => {
  reads.user.mockResolvedValue(null);
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(
    <SubscriptionThanksPage
      searchParams={Promise.resolve({ session_id: sessionId, returnTo: lesson })}
    />,
    {
      onError(error) {
        errors.push(error);
      },
    },
  );
  await stream.allReady;
  const callback =
    "/thanks/subscription?session_id=" + sessionId + "&returnTo=%2Flessons%2Fintro~123";
  expect(safeCallbackPath(callback)).toBe(callback);
  expect(errors).toEqual([
    expect.objectContaining({
      digest: expect.stringContaining("/login?callbackUrl=" + encodeURIComponent(callback)),
    }),
  ]);
  expect(reads.current).not.toHaveBeenCalled();
  expect(reads.retrieve).not.toHaveBeenCalled();
  expect(reads.access).not.toHaveBeenCalled();
});
