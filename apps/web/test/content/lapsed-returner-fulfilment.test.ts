import { expect, it, vi } from "vitest";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { EGGHEAD_STRIPE_CATALOGUE } from "@egghead/core/egghead-catalogue";
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";
import type { SignupRouteReaders } from "../../src/signup/signup-route";

// The guest fulfilment's billing port, as production wires it: the real
// runtimeNativeFulfillmentDeps, with only Stripe and routing's MySQL readers
// replaced. Rails can come back alive between the start and payment, and the
// port must ask routing again (PR 230 r2).
const ports = vi.hoisted(() => ({
  stripe: { current: null as unknown },
  readers: vi.fn<() => SignupRouteReaders>(),
}));
vi.mock("../../src/subscriptions/catalog", () => ({
  getMembershipServices: () => ({
    configuration: { live: false },
    payments: { stripe: ports.stripe.current },
  }),
}));
vi.mock("../../src/subscriptions/database", () => ({
  getMembershipDatabase: vi.fn(),
  getMembershipSqlClient: vi.fn(),
}));
vi.mock("../../src/signup/signup-route", async (original) => ({
  ...(await original<object>()),
  mysqlSignupRouteReaders: ports.readers,
}));

const { runtimeNativeFulfillmentDeps } = await import("../../src/signup/native-signup-fulfillment");

const now = Date.now();
const email = "returner@example.invalid";
function readers(live: boolean, suppressed = false): SignupRouteReaders {
  return {
    isSuppressed: async () => suppressed,
    isLifted: async () => false,
    cbUserExists: async () => false,
    isFormerAddress: async () => false,
    railsIdHeldByOtherCbUser: async () => false,
    legacyIndex: {
      newestCompletedRun: async () => ({
        seq: 1,
        completedAt: now - 60_000,
        keyFingerprint: "fixture",
      }),
      keyFingerprint: async () => "fixture",
      lookup: async () => [
        { railsUserId: parseRailsUserId("105"), hasLiveRailsSubscription: live },
      ],
    },
  };
}
function stripeWith(paid: object, rails: object) {
  const { stripe } = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  Object.assign(stripe.customers, {
    list: async () => ({ data: [{ id: "cus_rails" }], has_more: false }),
    search: async () => ({ data: [], has_more: false }),
    retrieve: async (id: string) => ({ id, balance: 0 }),
  });
  Object.assign(stripe.subscriptions, {
    list: async (query: { customer: string }) => ({
      data: [query.customer === "cus_guest" ? paid : rails],
      has_more: false,
    }),
  });
  Object.assign(stripe.invoices, { list: async () => ({ data: [], has_more: false }) });
  return stripe;
}
const item = {
  data: [{ price: { product: EGGHEAD_STRIPE_CATALOGUE.products[0], id: "price" } }],
  has_more: false,
};
const paid = { id: "sub_paid", customer: "cus_guest", status: "active", metadata: {}, items: item };
const ended = {
  id: "sub_rails",
  customer: "cus_rails",
  status: "canceled",
  ended_at: Math.floor(now / 1000) - 86_400,
  metadata: {},
  items: item,
};

it.each([
  ["routing still clears the address", readers(false), false],
  ["a live Rails subscription appeared since the start", readers(true), true],
  ["a suppression row appeared since the start", readers(false, true), true],
] as const)("an ended Rails plan at guest fulfilment: %s", async (_name, routed, overlap) => {
  ports.stripe.current = stripeWith(paid, ended);
  ports.readers.mockReturnValue(routed);
  const port = runtimeNativeFulfillmentDeps().billingOverlap;
  // The deps build their own route readers; count only the port's.
  ports.readers.mockClear();
  expect(await port(email, "cus_guest", "sub_paid")).toBe(overlap);
  expect(ports.readers).toHaveBeenCalled();
});

it("a live Rails plan at guest fulfilment overlaps without asking routing", async () => {
  ports.stripe.current = stripeWith(paid, { ...ended, status: "active", ended_at: null });
  const port = runtimeNativeFulfillmentDeps().billingOverlap;
  ports.readers.mockClear();
  expect(await port(email, "cus_guest", "sub_paid")).toBe(true);
  expect(ports.readers).not.toHaveBeenCalled();
});
