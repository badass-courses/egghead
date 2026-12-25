import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { CourseBuilder } from "@coursebuilder/server/http";
import type { CourseBuilderAction } from "@coursebuilder/core/types";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";

// The real route, config and package. Only the edges are stand-ins, and the
// package's Next wrapper, which needs a running server.
const io = vi.hoisted(() => {
  process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";
  process.env["STRIPE_WEBHOOK_SECRET"] = "synthetic-webhook-secret";
  process.env["AUTH_SECRET"] = "synthetic-auth-secret";
  return { user: vi.fn(), adapter: vi.fn(), send: vi.fn(), membership: vi.fn(), beta: vi.fn() };
});
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: io.user }));
vi.mock("../../src/db/adapter", () => ({
  getCourseBuilderAdapter: () => new Proxy({}, { get: (_, name) => () => io.adapter(name) }),
}));
vi.mock("../../src/inngest/client", () => ({ inngest: { send: io.send } }));
vi.mock("../../src/coursebuilder/config", async (original) => {
  const real = await original<typeof import("../../src/coursebuilder/config")>();
  const handle = (request: Request) => CourseBuilder(request, real.courseBuilderConfig);
  return { ...real, handlers: { GET: vi.fn(handle), POST: vi.fn(handle) } };
});
vi.mock("../../src/subscriptions/catalog", () => ({ isMembershipProduct: io.membership }));
vi.mock("../../src/runtime", async (original) => ({
  ...(await original<typeof import("../../src/runtime")>()),
  isReadOnlyBeta: io.beta,
}));

import { handlers } from "../../src/coursebuilder/config";
import { GET, POST } from "../../src/app/api/coursebuilder/[...nextCourseBuilder]/route";

const routes = { GET, POST };
const methods = ["GET", "POST"] as const;

// TypeScript refuses this list when a package update adds or drops an action.
const actions = Object.keys({
  webhook: true,
  srt: true,
  session: true,
  "subscribe-to-list": true,
  checkout: true,
  redeem: true,
  "prices-formatted": true,
  subscriber: true,
  purchases: true,
  lookup: true,
  claimed: true,
  nameUpdate: true,
  transfer: true,
  refund: true,
  "create-magic-link": true,
} satisfies Record<CourseBuilderAction, true>);

/** Every action but the two with an open route, in every spelling. */
const closedActions = actions
  .filter((action) => action !== "session" && action !== "webhook")
  .flatMap((action) => [
    action,
    `${action}/`,
    `${action}/stripe`,
    `/${action}`,
    `${action.charAt(0).toUpperCase()}${action.slice(1)}`,
    `%${action.charCodeAt(0).toString(16)}${action.slice(1)}`,
    `session/${action}`,
    `session/../${action}`,
    `session/%2e%2e/${action}`,
    `webhook/stripe/${action}`,
    `${action}?productId=synthetic`,
    `${action}?next=/api/coursebuilder/session`,
    `${action}#/session`,
  ]);

/** Other ways to write the two open routes. */
const nearlyOpen = [
  "",
  "session/",
  "/session",
  "Session",
  "%73ession",
  "session/stripe",
  "webhook",
  "webhook/stripe/",
  "webhook//stripe",
  "/webhook/stripe",
  "webhook/Stripe",
  "webhook/strip%65",
  "webhook%2Fstripe",
  "webhook/deepgram",
  "future-action",
];

const call = (method: "GET" | "POST", path: string, headers?: HeadersInit) =>
  routes[method](
    new NextRequest(`https://egghead.io/api/coursebuilder/${path}`, {
      method,
      ...(method === "POST" ? { body: "{}" } : {}),
      ...(headers ? { headers } : {}),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  io.user.mockResolvedValue(null);
  io.membership.mockResolvedValue(false);
  io.beta.mockReturnValue(false);
});

const closed = methods.flatMap((method) =>
  [
    ...closedActions,
    ...nearlyOpen,
    // Each open route answers one method only.
    method === "GET" ? "webhook/stripe" : "session",
  ].map((path) => [method, path] as const),
);

it.each(closed)("%s closes %s", async (method, path) => {
  const response = await call(method, path);
  expect(response.status).toBe(404);
  expect(await response.text()).toBe("");
  for (const handler of [handlers.GET, handlers.POST]) expect(handler).not.toHaveBeenCalled();
  for (const edge of [io.adapter, io.send, io.user]) expect(edge).not.toHaveBeenCalled();
});

it("tells a signed-in member who they are", async () => {
  io.user.mockResolvedValue({ id: "user_synthetic", email: "member@example.test", name: "Member" });
  const response = await call("GET", "session");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ user: { id: "user_synthetic" } });
});

it("tells a signed-out caller there is no user", async () => {
  const response = await call("GET", "session");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ user: null });
});

it.each([undefined, { "stripe-signature": "t=1,v1=synthetic" }])(
  "refuses a webhook without a valid signature",
  async (headers) => {
    const response = await call("POST", "webhook/stripe", headers);
    expect(response.status).toBe(400);
    expect(io.adapter).not.toHaveBeenCalled();
    expect(io.send).not.toHaveBeenCalled();
  },
);

it("hands a signed webhook to the package", async () => {
  const payments = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic-webhook-secret",
  });
  const body = JSON.stringify({ id: "evt_synthetic", type: "synthetic", data: { object: {} } });
  const signature = payments.stripe.webhooks.generateTestHeaderString({
    payload: body,
    secret: "synthetic-webhook-secret",
  });
  const response = await POST(
    new NextRequest("https://egghead.io/api/coursebuilder/webhook/stripe", {
      method: "POST",
      body,
      headers: { "stripe-signature": signature },
    }),
  );
  expect(response.status).toBe(200);
  expect(handlers.POST).toHaveBeenCalledOnce();
});

it("keeps both open routes on beta, which acknowledges a webhook and does nothing", async () => {
  io.beta.mockReturnValue(true);
  const session = await call("GET", "session");
  expect(session.status).toBe(200);
  expect(await session.json()).toMatchObject({ user: null });
  const webhook = await call("POST", "webhook/stripe");
  expect(webhook.status).toBe(200);
  expect(await webhook.json()).toEqual({ received: true, skipped: "writes-blocked" });
  expect(handlers.POST).not.toHaveBeenCalled();
});

it.each(methods)("%s sends an old membership link to pricing, except on beta", async (method) => {
  io.membership.mockResolvedValue(true);
  const link = "checkout/stripe?productId=synthetic";
  const response = await call(method, link);
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("https://egghead.io/pricing");
  expect((await call(method, `${link}&productId=second`)).status).toBe(404);
  io.beta.mockReturnValue(true);
  expect((await call(method, link)).status).toBe(404);
});
