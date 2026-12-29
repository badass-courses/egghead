import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import Stripe from "stripe";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A plan our import names and Stripe doesn't have, through the real reads: the import's
// plan list, the read of each plan, and the check that sign-up asks. Whatever wraps
// Stripe's error on the way would turn the answer into "try again" for good.
const f = vi.hoisted(() => ({
  provider: vi.fn<() => unknown>(),
  services: vi.fn<() => unknown>(),
}));
vi.mock("../../src/db/adapter", () => ({
  getEggheadDatabase: () => ({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "user-1" }] }) }) }),
  }),
}));
vi.mock("../../src/db/local-docker", () => ({
  getEggheadMysqlPool: () => ({
    execute: async (sql: string) => [
      sql.includes("FROM GrantSubscriptionMap")
        ? [{ stripeSubscriptionId: "sub_gone" }]
        : [{ sourceId: "grant-1" }],
      [],
    ],
  }),
}));
vi.mock("../../src/subscriptions/status", () => ({
  hasImportedSubscriptionAccess: async () => false,
}));
vi.mock("../../src/subscriptions/catalog", () => ({ getMembershipServices: f.services }));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getMembershipStripeProvider: f.provider,
  getSiteUrl: () => "https://egghead.example",
}));
import { parseRailsUserId } from "../../src/signup/legacy-identity-index";
import { hasRunningOldPlan } from "../../src/signup/old-plan";
import { EndedPlanUnreadError } from "../../src/subscriptions/pilot";

const person = { emailNormalized: "member@example.invalid", railsUserId: parseRailsUserId(105) };
const missing = (what: string) =>
  new Stripe.errors.StripeInvalidRequestError({
    type: "invalid_request_error",
    code: "resource_missing",
    message: `No such ${what}`,
  });
const plan = (status: string) => async () => ({ id: "sub_gone", status, customer: "cus_gone" });
const refuse = (error: Error) => async () => {
  throw error;
};
const none = async () => ({ data: [], has_more: false });

function stripeAnswers(retrieve: { plan: () => unknown; customer: () => unknown }) {
  const payments = new StripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  Object.assign(payments.stripe.subscriptions, { retrieve: retrieve.plan, list: none });
  Object.assign(payments.stripe.customers, {
    retrieve: retrieve.customer,
    list: none,
    search: none,
  });
  f.provider.mockReturnValue({ options: { paymentsAdapter: payments } });
  f.services.mockReturnValue({ payments });
}

beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  ["plan", { plan: refuse(missing("subscription")), customer: refuse(missing("customer")) }],
  ["customer", { plan: plan("active"), customer: refuse(missing("customer")) }],
])("Stripe doesn't have the %s: refused, and a person is told", async (_what, answers) => {
  const alert = vi.spyOn(console, "error").mockImplementation(() => {});
  stripeAnswers(answers);
  expect(await hasRunningOldPlan(person)).toBe(true);
  expect(alert.mock.calls).toEqual([["[egghead-subscriptions] alert=old-plan-missing {}"]]);
});

it("Stripe doesn't answer: try again. The plan is over: no old plan", async () => {
  const alert = vi.spyOn(console, "error").mockImplementation(() => {});
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const down = new Stripe.errors.StripeConnectionError({ type: "api_error", message: "lost" });
  const customer = refuse(new Error("not asked"));
  stripeAnswers({ plan: refuse(down), customer });
  await expect(hasRunningOldPlan(person)).rejects.toThrow(EndedPlanUnreadError);
  expect(warning).toHaveBeenCalledTimes(1);
  stripeAnswers({ plan: plan("canceled"), customer });
  expect(await hasRunningOldPlan(person)).toBe(false);
  expect(alert).not.toHaveBeenCalled();
});
