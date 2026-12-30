import { inspect } from "node:util";
import Stripe from "stripe";
import { getVercelOidcToken } from "@vercel/oidc";
import { MEMBER_PATH } from "@egghead/core/membership-request";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleMembershipRequest } from "../../../builder-egghead/src/server/membership/requests";
import {
  getMembershipStripeProvider,
  MembershipStripePaymentAdapter,
} from "../../src/coursebuilder/stripe-provider";
import { disputePathCheck } from "../../src/inngest/dispute-path-check";

// Web's real job, its real signed request, and builder's real answer to it. Only Stripe is
// made up, and it's the same one for both.
vi.mock("@vercel/oidc", () => ({ getVercelOidcToken: vi.fn() }));
vi.mock(import("../../src/coursebuilder/stripe-provider"), async (original) => {
  const real = await original();
  return { ...real, getMembershipStripeProvider: vi.fn(real.getMembershipStripeProvider) };
});

const SETTING = "dp_synthetic,cus_synthetic,sub_synthetic";
const KEY = "7".repeat(64);
const host = "shop.connect.psdb.cloud/egghead";
const web = {
  VERCEL_ENV: "production",
  VERCEL_PROJECT_ID: "prj_T1t8OV2WYbs0KFfbaAPEYKl6OIDC",
  EGGHEAD_RUNTIME: "production",
  DATABASE_URL: `mysql://reader:synthetic@${host}`,
  SUBSCRIPTION_WRITER_DATABASE_URL: `mysql://buyer:synthetic@${host}?sslaccept=strict`,
  SUBSCRIPTION_WRITER_USERNAME: "buyer",
  EGGHEAD_SUBSCRIPTION_WRITER_ENABLED: "1",
  SUBSCRIPTION_STRIPE_READ_KEY: "rk_live_synthetic",
  SUBSCRIPTION_STRIPE_WEBHOOK_SECRET: "whsec_synthetic",
  EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic",
  NEXT_PUBLIC_APP_URL: "https://egghead-web.vercel.app",
  SUBSCRIPTION_BUILDER_HMAC_KEY: KEY,
  EGGHEAD_PRO_PRODUCT: "prod_fixture",
  EGGHEAD_PRO_MONTHLY_PRICE: "price_monthly",
  EGGHEAD_PRO_QUARTERLY_PRICE: "price_quarterly",
  EGGHEAD_PRO_ANNUAL_PRICE: "price_annual",
  INNGEST_EVENT_KEY: "synthetic-event",
  INNGEST_SIGNING_KEY: "signkey-prod-synthetic",
  EGGHEAD_DISPUTE_PATH_CHECK: SETTING,
};
const builder = {
  VERCEL_ENV: "production",
  VERCEL_PROJECT_ID: "prj_OtARiXifs2peRMefbLqjN0PxguRg",
  STRIPE_SECRET_TOKEN: "sk_live_synthetic",
  SUBSCRIPTION_BUILDER_HMAC_KEY: KEY,
  EGGHEAD_MEMBERSHIP_ADAPTER: "1",
};

/** Every request to Stripe, from either side. */
let toStripe: string[] = [];
/** How often web asked builder. */
let toBuilder = 0;
let plan = { status: "canceled" };
let dispute = { status: "lost", moved: [-2500] };
let stripeDown = false;
let builderEnv: Record<string, string | undefined> = builder;
const items = {
  has_more: false,
  data: [{ price: { id: "price_a", product: "prod_BTdt78mcsaExze" } }],
};
const invoice = { id: "in_synthetic", subscription: "sub_synthetic", lines: items };

async function answer(input: RequestInfo | URL, init?: RequestInit) {
  const asked = new Request(input, init);
  const { pathname } = new URL(asked.url);
  toStripe.push(`${asked.method} ${pathname}`);
  if (stripeDown) return Response.json({ error: { type: "api_error" } }, { status: 500 });
  if (pathname === "/v1/disputes/dp_synthetic")
    return Response.json({
      id: "dp_synthetic",
      livemode: true,
      status: dispute.status,
      charge: { id: "ch_synthetic", customer: "cus_synthetic", invoice },
      balance_transactions: dispute.moved.map((amount) => ({ amount, created: 2000 })),
    });
  if (pathname === "/v1/subscriptions/sub_synthetic") {
    if (asked.method === "DELETE") plan = { status: "canceled" };
    return Response.json({
      id: "sub_synthetic",
      livemode: true,
      customer: "cus_synthetic",
      created: 1000,
      metadata: {},
      items,
      status: plan.status,
    });
  }
  return Response.json({ id: pathname.split("/").at(-1), livemode: true, metadata: {} });
}
const stripeWith = (key: string) =>
  new Stripe(key, { maxNetworkRetries: 0, httpClient: Stripe.createFetchHttpClient(answer) });

const realProvider = vi.mocked(getMembershipStripeProvider).getMockImplementation();
let lines: { level: string; line: unknown[] }[] = [];
beforeEach(() => {
  toStripe = [];
  toBuilder = 0;
  plan = { status: "canceled" };
  dispute = { status: "lost", moved: [-2500] };
  stripeDown = false;
  builderEnv = builder;
  lines = [];
  for (const [name, value] of Object.entries(web)) vi.stubEnv(name, value);
  if (realProvider) vi.mocked(getMembershipStripeProvider).mockImplementation(realProvider);
  for (const level of ["info", "warn", "error", "log"] as const)
    vi.spyOn(console, level).mockImplementation((...line) => {
      lines.push({ level, line });
    });
  // Made while the setup is whole, so that a case which breaks it still gets to the job.
  const provider = getMembershipStripeProvider();
  const adapter = provider?.options.paymentsAdapter;
  if (!(adapter instanceof MembershipStripePaymentAdapter)) throw new Error("No Stripe");
  adapter.stripe = stripeWith("rk_live_synthetic");
  vi.mocked(getMembershipStripeProvider).mockReturnValue(provider);
  vi.mocked(getVercelOidcToken).mockResolvedValue("synthetic-identity");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    toBuilder++;
    return handleMembershipRequest(
      new Request(url, init),
      MEMBER_PATH,
      async () => stripeWith("sk_live_synthetic"),
      builderEnv,
    );
  });
});
afterEach(() => {
  // Every test, every line, from both sides.
  expect(inspect(lines, { depth: null })).not.toMatch(/(cus|sub|dp|du|ch|in|prod|price)_/);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function job() {
  const run: unknown = Reflect.get(disputePathCheck, "fn");
  if (typeof run !== "function") throw new Error("Missing job");
  const step = { run: async (_: string, work: () => unknown) => work() };
  const result: unknown = await run({ event: {}, step });
  return result;
}
/** What Inngest does once the tries are used up. Of the error only plain data is left. */
function givenUp(error: unknown) {
  const options: unknown = Reflect.get(disputePathCheck, "opts");
  const onFailure: unknown =
    typeof options === "object" && options !== null ? Reflect.get(options, "onFailure") : null;
  if (typeof onFailure !== "function" || !(error instanceof Error)) throw new Error("No alarm");
  onFailure({ error: { name: "Error", message: error.message } });
}
const alerts = () => lines.filter(({ level }) => level === "error").map(({ line }) => line);
const alarm = (reason: string) => [
  [`[egghead-subscriptions] alert=dispute-path-check {"reason":"${reason}"}`],
];
const cancels = () => toStripe.filter((asked) => !asked.startsWith("GET "));

it.each(["canceled", "incomplete_expired"])(
  "goes the whole way with a plan that's %s, and says so in one line",
  async (status) => {
    plan = { status };
    expect(await job()).toEqual({ status: "works" });
    expect(lines).toEqual([
      { level: "info", line: ["[egghead-subscriptions] receipt=dispute-path-check {}"] },
    ]);
    expect(toBuilder).toBe(1);
    // Both sides read the plan, and builder proved the dispute.
    expect(toStripe.filter((asked) => asked.includes("/subscriptions/"))).toHaveLength(2);
    expect(toStripe).toContain("GET /v1/disputes/dp_synthetic");
    expect(cancels()).toEqual([]);
  },
);

it.each(["active", "trialing", "past_due", "unpaid", "paused", "incomplete", "new-at-stripe"])(
  "with a plan that's %s, builder isn't asked and neither side sends a cancel",
  async (status) => {
    plan = { status };
    expect(await job()).toEqual({ status: "plan-not-over" });
    expect(alerts()).toEqual(alarm("plan-not-over"));
    expect(toBuilder).toBe(0);
    expect(toStripe).toEqual(["GET /v1/subscriptions/sub_synthetic"]);
    expect(plan).toEqual({ status });
  },
);

it("does nothing at all without the setting", async () => {
  vi.stubEnv("EGGHEAD_DISPUTE_PATH_CHECK", undefined);
  expect(await job()).toEqual({ status: "off" });
  expect([lines, toStripe, toBuilder]).toEqual([[], [], 0]);
});

it.each([
  "dp_synthetic,cus_synthetic",
  "sub_synthetic,cus_synthetic,dp_synthetic",
  "dp_synthetic,cus_synthetic,sub_synthetic,sub_other",
  "dp_synthetic cus_synthetic sub_synthetic",
])("asks nobody with a setting it can't read, and says so at once", async (setting) => {
  vi.stubEnv("EGGHEAD_DISPUTE_PATH_CHECK", setting);
  expect(await job()).toEqual({ status: "setting-malformed" });
  expect(alerts()).toEqual(alarm("setting-malformed"));
  expect([toStripe, toBuilder]).toEqual([[], 0]);
});

it("reads the setting with spaces after the commas, too", async () => {
  vi.stubEnv("EGGHEAD_DISPUTE_PATH_CHECK", SETTING.replaceAll(",", ", "));
  expect(await job()).toEqual({ status: "works" });
});

it("asks nobody while membership changes are off, and raises the alarm", async () => {
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined);
  expect(await job()).toEqual({ status: "writes-blocked" });
  expect(alerts()).toEqual(alarm("writes-blocked"));
  expect(lines.map(({ level }) => level)).toEqual(["warn", "error"]);
  expect(inspect(lines)).toContain("skipped reason=writes-blocked");
  expect([toStripe, toBuilder]).toEqual([[], 0]);
});

it("names a won dispute at once: the setting needs one the bank kept", async () => {
  dispute = { status: "won", moved: [-2500, 2500] };
  expect(await job()).toEqual({ status: "money-returned" });
  expect(alerts()).toEqual(alarm("money-returned"));
});

it("doesn't ask twice when builder says it ended something, or the second answer would hide it", async () => {
  // Can't happen at Stripe: an ended plan stays ended. If it ever does, somebody has to know.
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    toBuilder++;
    plan = { status: "active" };
    return handleMembershipRequest(
      new Request(url, init),
      MEMBER_PATH,
      async () => stripeWith("sk_live_synthetic"),
      builderEnv,
    );
  });
  expect(await job()).toEqual({ status: "cancelled" });
  expect(alerts()).toEqual(alarm("cancelled"));
  expect(toBuilder).toBe(1);
});

it.each<[string, string, () => void]>([
  [
    "the two keys don't match",
    "builder-refused",
    () => (builderEnv = { ...builder, SUBSCRIPTION_BUILDER_HMAC_KEY: "8".repeat(64) }),
  ],
  [
    "web has no key",
    "builder-refused",
    () => vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", undefined),
  ],
  [
    "builder's switch is off",
    "builder-refused",
    () => (builderEnv = { ...builder, EGGHEAD_MEMBERSHIP_ADAPTER: undefined }),
  ],
  ["the money never left", "builder-refused", () => (dispute = { status: "lost", moved: [] })],
  ["Stripe is down", "plan-unread", () => (stripeDown = true)],
  [
    "web has no Stripe",
    "web-not-ready",
    () => vi.mocked(getMembershipStripeProvider).mockReturnValue(null),
  ],
  [
    "web's setup is broken",
    "web-not-ready",
    () => vi.stubEnv("SUBSCRIPTION_WRITER_USERNAME", undefined),
  ],
])("tries again when %s, and raises the alarm after the last try", async (_, reason, breakIt) => {
  breakIt();
  const error: unknown = await job().catch((thrown: unknown) => thrown);
  expect(alerts()).toEqual([]);
  givenUp(error);
  expect(alerts()).toEqual(alarm(reason));
  expect(cancels()).toEqual([]);
});

it("says nothing about an error it doesn't know", () => {
  givenUp(new Error("No such subscription: 'sub_synthetic'"));
  expect(alerts()).toEqual(alarm("unknown"));
});
