import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const deps = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  product: vi.fn(),
  membership: vi.fn(),
  webhook: vi.fn(),
}));
vi.mock("../../src/coursebuilder/config", () => ({ handlers: { GET: deps.get, POST: deps.post } }));
vi.mock("../../src/workshops/catalog", () => ({ isWorkshopProduct: deps.product }));
vi.mock("../../src/subscriptions/catalog", () => ({ isMembershipProduct: deps.membership }));
vi.mock("../../src/subscriptions/webhook", () => ({ handleSubscriptionDeletion: deps.webhook }));
vi.mock("../../src/workshops/payments", () => ({ getWorkshopPayments: vi.fn() }));
vi.mock("../../src/env", () => ({ getEnv: vi.fn() }));
vi.mock("../../src/runtime", () => ({ isReadOnlyBeta: () => false }));
vi.mock("../../src/inngest/client", () => ({ inngest: { send: vi.fn() } }));
vi.mock("../../src/workshops/checkout-contract", () => ({
  localWorkshopPurchasesEnabled: () => false,
}));

import { GET, POST } from "../../src/app/api/coursebuilder/[...nextCourseBuilder]/route";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  deps.get.mockImplementation(async () => new Response("get"));
  deps.post.mockImplementation(async () => new Response("post"));
  deps.product.mockResolvedValue(false);
  deps.membership.mockResolvedValue(false);
  deps.webhook.mockResolvedValue(null);
});

for (const handler of [GET, POST]) {
  for (const path of [
    "checkout/stripe",
    "checkout/stripe/",
    "checkout",
    "prices-formatted",
    "prices-formatted/stripe",
  ]) {
    it(`${handler.name} closes SDK ${path} before catalog or provider handlers`, async () => {
      vi.stubEnv("EGGHEAD_FREE_MODE", "1");
      const response = await handler(
        new NextRequest(`https://egghead.io/api/coursebuilder/${path}?productId=synthetic`),
      );
      expect(response.status).toBe(403);
      expect(deps.product).not.toHaveBeenCalled();
      expect(deps.membership).not.toHaveBeenCalled();
      expect(deps.get).not.toHaveBeenCalled();
      expect(deps.post).not.toHaveBeenCalled();
      expect(deps.webhook).not.toHaveBeenCalled();
    });
  }
  for (const path of ["checkout", "checkout/stripe", "checkout/stripe/"]) {
    it.each(["0", "1"])(
      `${handler.name} sends memberships from ${path} through pricing with checkout enabled=%s`,
      async (enabled) => {
        deps.membership.mockResolvedValue(true);
        vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", enabled);
        const response = await handler(
          new NextRequest(`https://egghead.io/api/coursebuilder/${path}?productId=pro&quantity=5`, {
            method: handler === GET ? "GET" : "POST",
          }),
        );
        expect(response.status).toBe(303);
        expect(response.headers.get("location")).toBe("https://egghead.io/pricing");
        expect(deps.get).not.toHaveBeenCalled();
        expect(deps.post).not.toHaveBeenCalled();
        expect(deps.webhook).not.toHaveBeenCalled();
      },
    );
  }
  it(`${handler.name} keeps workshop purchases on their own landing page`, async () => {
    deps.product.mockResolvedValue(true);
    const response = await handler(
      new NextRequest("https://egghead.io/api/coursebuilder/checkout/stripe?productId=workshop"),
    );
    expect(response.status).toBe(403);
    expect(deps.membership).not.toHaveBeenCalled();
    expect(deps.get).not.toHaveBeenCalled();
    expect(deps.post).not.toHaveBeenCalled();
  });
  // Every route the published package has, and spellings of the open ones.
  it.each([
    "checkout/stripe?productId=synthetic",
    "prices-formatted",
    "redeem",
    "claimed",
    "claimed/stripe",
    "transfer",
    "refund",
    "refund/stripe",
    "lookup",
    "create-magic-link",
    "subscribe-to-list",
    "subscriber",
    "purchases?userId=synthetic",
    "srt?videoResourceId=synthetic",
    "nameUpdate",
    "webhook",
    "webhook/deepgram",
    "webhook/stripe/claimed",
    "session/claimed",
    "%63laimed",
    "x/../claimed",
    "/claimed",
    "",
    ...(handler === GET ? ["webhook/stripe"] : ["session"]),
  ])(`${handler.name} closes %s`, async (path) => {
    const url = `https://egghead.io/api/coursebuilder/${path}`;
    const response = await handler(new NextRequest(url, { method: handler.name }));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    for (const reached of [deps.get, deps.post, deps.webhook])
      expect(reached).not.toHaveBeenCalled();
  });
}
it.each([
  ["session", "0"],
  ["session/", "0"],
  ["session", "1"],
])("keeps %s open with free mode %s", async (path, freeMode) => {
  vi.stubEnv("EGGHEAD_FREE_MODE", freeMode);
  const response = await GET(new NextRequest(`https://egghead.io/api/coursebuilder/${path}`));
  expect(await response.text()).toBe("get");
});
it("keeps the Stripe webhook open", async () => {
  const url = "https://egghead.io/api/coursebuilder/webhook/stripe";
  const response = await POST(new NextRequest(url, { method: "POST" }));
  expect(await response.text()).toBe("post");
  expect(deps.webhook).toHaveBeenCalledOnce();
});
