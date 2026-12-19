import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getVercelOidcToken } from "@vercel/oidc";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import {
  verifyMembershipRequest,
  sealMembershipReply,
  MEMBER_PATH,
} from "@egghead/core/membership-request";
import { membershipCustomerMetadata } from "@egghead/core/membership-offer";
import {
  builderCheckout,
  builderCustomers,
  expireBuilderCheckout,
  builderPortal,
} from "../../src/subscriptions/builder-payments";
vi.mock("@vercel/oidc", () => ({ getVercelOidcToken: vi.fn() }));
import { subscriptionCheckoutReady } from "../../src/subscriptions/configuration";
import {
  assertMembershipWritesAllowed,
  membershipWritesAllowed,
  membershipDeliveryAllowed,
  assertTeamWritesAllowed,
  teamWritesAllowed,
} from "../../src/subscriptions/write-policy";
import {
  getStripeProvider,
  getMembershipStripeProvider,
} from "../../src/coursebuilder/stripe-provider";
import { subscriptionWriterOptions } from "../../src/subscriptions/production";

const host = "shop.connect.psdb.cloud/egghead";
const env = {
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
  EGGHEAD_PRO_PRODUCT: "prod_fixture",
  EGGHEAD_PRO_MONTHLY_PRICE: "price_monthly",
  EGGHEAD_PRO_QUARTERLY_PRICE: "price_quarterly",
  EGGHEAD_PRO_ANNUAL_PRICE: "price_annual",
  INNGEST_EVENT_KEY: "synthetic-event",
  INNGEST_SIGNING_KEY: "signkey-prod-synthetic",
};
function configure(overrides: Record<string, string | undefined> = {}) {
  for (const [key, value] of Object.entries({
    STRIPE_SECRET_TOKEN: undefined,
    STRIPE_WEBHOOK_SECRET: undefined,
    EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: undefined,
    EGGHEAD_SUBSCRIPTION_PRODUCT_ID: undefined,
    EGGHEAD_LOCAL_MEMBERSHIP: undefined,
    VERCEL_PROJECT_NAME: "egghead-web",
    ...env,
    ...overrides,
  }))
    vi.stubEnv(key, value);
}
afterEach(() => vi.unstubAllEnvs());

describe("Production membership activation", () => {
  it("keeps fulfillment open when checkout is paused and leaves generic Stripe disconnected", () => {
    configure();
    expect(membershipWritesAllowed()).toBe(true);
    expect(membershipDeliveryAllowed()).toBe(true);
    expect(teamWritesAllowed()).toBe(false);
    expect(() => assertTeamWritesAllowed()).toThrow("Team changes are closed");
    expect(subscriptionCheckoutReady()).toBe(false);
    expect(getStripeProvider()).toBeNull();
    expect(getMembershipStripeProvider()?.options.paymentsAdapter).toBeDefined();
    expect(subscriptionWriterOptions()).toMatchObject({
      host: "shop.connect.psdb.cloud",
      database: "@primary",
      user: "buyer",
      multipleStatements: false,
      timezone: "Z",
      ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
    });
  });
  it("needs a product and a working sign-in path in addition to both switches for new sales", () => {
    configure({ EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1" });
    expect(subscriptionCheckoutReady()).toBe(false);
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_PRODUCT_ID", "egghead-pro");
    expect(subscriptionCheckoutReady()).toBe(false);
    vi.stubEnv("AUTH_SECRET", "synthetic");
    vi.stubEnv("GITHUB_CLIENT_ID", "synthetic");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "synthetic");
    vi.stubEnv("AUTH_DATABASE_URL", `mysql://login:synthetic@${host}`);
    expect(subscriptionCheckoutReady()).toBe(false);
    vi.stubEnv("SEND_EMAILS", "true");
    vi.stubEnv("POSTMARK_API_KEY", "synthetic");
    vi.stubEnv("POSTMARK_FROM_EMAIL", "synthetic@example.test");
    vi.stubEnv("SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION", "bpc_synthetic");
    expect(subscriptionCheckoutReady()).toBe(false);
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", "1");
    expect(subscriptionCheckoutReady()).toBe(false);
    vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", "a".repeat(64));
    expect(subscriptionCheckoutReady()).toBe(true);
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", undefined);
    expect(subscriptionCheckoutReady()).toBe(false);
    vi.stubEnv("EGGHEAD_LOGIN_ONLY_CANARY", "1");
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined);
    expect(subscriptionCheckoutReady()).toBe(false);
  });
  it.each(Object.keys(env))("a missing %s keeps the writer closed", (key) => {
    configure({ [key]: undefined });
    expect(membershipWritesAllowed()).toBe(false);
    expect(() => assertMembershipWritesAllowed()).toThrow();
  });
  it.each([
    ["EGGHEAD_PRO_PRODUCT", "price_unexpected"],
    ["EGGHEAD_PRO_QUARTERLY_PRICE", "price_annual"],
    ["EGGHEAD_RUNTIME", "beta"],
    ["VERCEL_ENV", "preview"],
    ["VERCEL_PROJECT_NAME", "beta-egghead"],
    ["VERCEL_PROJECT_ID", "different"],
    ["EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "true"],
    ["SUBSCRIPTION_WRITER_USERNAME", "not-buyer"],
    ["EGGHEAD_DB_READ_ONLY", "guard"],
    ["SUBSCRIPTION_WRITER_DATABASE_URL", env.DATABASE_URL],
    ["SUBSCRIPTION_WRITER_DATABASE_URL", "mysql://buyer:synthetic@shop.connect.psdb.cloud/other"],
    [
      "SUBSCRIPTION_WRITER_DATABASE_URL",
      "mysql://buyer:synthetic@different.connect.psdb.cloud/egghead",
    ],
    ["SUBSCRIPTION_WRITER_DATABASE_URL", "mysql://buyer:synthetic@127.0.0.1/egghead_test"],
    [
      "SUBSCRIPTION_WRITER_DATABASE_URL",
      "mysql://buyer:synthetic@shop.connect.psdb.cloud/egghead?multipleStatements=true",
    ],
    ["AUTH_DATABASE_URL", env.SUBSCRIPTION_WRITER_DATABASE_URL],
    ["GRANT_WRITER_DATABASE_URL", env.SUBSCRIPTION_WRITER_DATABASE_URL],
    ["SUBSCRIPTION_STRIPE_READ_KEY", "rk_test_synthetic"],
    ["SUBSCRIPTION_STRIPE_READ_KEY", "sk_live_synthetic"],
    ["NEXT_PUBLIC_APP_URL", "https://other.example"],
    ["INNGEST_DEV", "1"],
  ])("refuses an unsafe %s", (name, value) => {
    if (!name || !value) throw new Error("Incomplete fixture");
    configure({ [name]: value });
    expect(membershipWritesAllowed()).toBe(false);
    expect(() => subscriptionWriterOptions()).toThrow();
  });
  it("retries delivery on broken active configuration, without leaking a database URL", () => {
    configure({ SUBSCRIPTION_WRITER_DATABASE_URL: "invalid-private-url" });
    expect(membershipWritesAllowed()).toBe(false);
    expect(() => membershipDeliveryAllowed()).toThrow(
      "Membership writer configuration is unavailable",
    );
    expect(() => subscriptionWriterOptions()).toThrow(
      "Membership writer configuration is unavailable",
    );
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined);
    expect(membershipDeliveryAllowed()).toBe(false);
  });
});

describe("Payments from the production membership writer", () => {
  const key = "6".repeat(64);
  const oidc = vi.mocked(getVercelOidcToken);
  const send = vi.fn<typeof fetch>();
  const reply = (value: unknown) => async (_url: Parameters<typeof fetch>[0], init?: RequestInit) =>
    Response.json(sealMembershipReply(value, key, new Headers(init?.headers)));
  const buyer = { userId: "buyer", customerId: "cus_synthetic" };
  const email = "buyer@example.invalid";
  const order = {
    ...buyer,
    organizationId: "org",
    attempt: "e2df70b0-bb9f-434a-a48b-a75ca2a3ca7a",
  };
  const portal = { action: "portal", ...buyer, subscriptionId: "sub_example" } as const;
  const checkout = {
    action: "checkout",
    ...order,
    priceId: "egghead-pro-annual",
    stripePriceId: "price_annual",
    country: "US",
  } as const;
  const hosted = {
    id: "cs_live_synthetic",
    url: "https://checkout.stripe.com/c/pay/synthetic",
    expires_at: 1900000000,
    livemode: true,
  };
  const expire = { action: "expire", ...order, sessionId: hosted.id } as const;
  const portalUrl = "https://billing.stripe.com/p/synthetic";
  const customer = {
    id: buyer.customerId,
    livemode: true,
    metadata: membershipCustomerMetadata(buyer.userId),
    email,
  };
  function customers(row: unknown = customer) {
    const { stripe } = new StripePaymentAdapter({
      stripeToken: "sk_test_synthetic",
      stripeWebhookSecret: "synthetic",
    });
    Object.assign(stripe.customers, { retrieve: vi.fn().mockResolvedValue(row) });
    return builderCustomers(stripe, buyer.userId);
  }
  beforeEach(() => {
    configure({ SUBSCRIPTION_BUILDER_HMAC_KEY: key });
    oidc.mockReset().mockResolvedValue("synthetic-production-identity");
    send.mockReset();
    vi.stubGlobal("fetch", send);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("signs the expected apex for checkout and portal without supplying a URL", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
    send.mockImplementationOnce(reply(hosted)).mockImplementationOnce(reply({ url: portalUrl }));
    await builderCheckout(checkout);
    await builderPortal(portal);
    const verified = await Promise.all(
      send.mock.calls.map(([url, init]) =>
        verifyMembershipRequest(new Request(url, init), MEMBER_PATH, key),
      ),
    );
    expect(verified.map((row) => row?.input)).toEqual([
      { ...checkout, apex: true },
      { ...portal, apex: true },
    ]);
  });

  it("posts only the four signed operations to the production builder without forwarding cookies or following redirects", async () => {
    send
      .mockImplementationOnce(reply({ id: buyer.customerId }))
      .mockImplementationOnce(reply(hosted))
      .mockImplementationOnce(reply({ status: "expired" }))
      .mockImplementationOnce(reply({ url: portalUrl }));
    expect(await customers().create({ email })).toEqual(customer);
    expect(await builderCheckout(checkout)).toEqual(hosted);
    expect(await expireBuilderCheckout(expire)).toBe("expired");
    // The member must still be able to cancel when sales are suspended.
    expect(subscriptionCheckoutReady()).toBe(false);
    expect(await builderPortal(portal)).toBe(portalUrl);
    expect(oidc).toHaveBeenCalledTimes(4);
    const verified = await Promise.all(
      send.mock.calls.map(async ([url, init]) => {
        expect(url).toBe("https://builder.egghead.io/api/egghead/membership");
        expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
        const request = new Request(url, init);
        expect(request.headers.get("x-vercel-trusted-oidc-idp-token")).toBe(
          "synthetic-production-identity",
        );
        expect(request.headers.has("cookie")).toBe(false);
        expect(request.headers.has("authorization")).toBe(false);
        return verifyMembershipRequest(request, MEMBER_PATH, key);
      }),
    );
    expect(verified.map((row) => row?.input)).toEqual([
      { action: "customer", userId: buyer.userId, email },
      checkout,
      expire,
      portal,
    ]);
    expect(new Set(verified.map((row) => row?.requestId)).size).toBe(4);
  });
  it.each([
    { deleted: true },
    { livemode: false },
    { id: "cus_unrelated" },
    { email: "other@example.invalid" },
    { metadata: membershipCustomerMetadata("different") },
  ])("refuses a customer outside this account or environment", async (patch) => {
    send.mockImplementationOnce(reply({ id: buyer.customerId }));
    await expect(customers({ ...customer, ...patch }).create({ email })).rejects.toThrow(
      "Membership payments are unavailable",
    );
  });
  it("stops before sending if the project, signing key or runtime identity is unavailable", async () => {
    configure({ VERCEL_ENV: "preview", SUBSCRIPTION_BUILDER_HMAC_KEY: key });
    await expect(builderCheckout(checkout)).rejects.toThrow();
    configure({ SUBSCRIPTION_BUILDER_HMAC_KEY: undefined });
    await expect(builderCheckout(checkout)).rejects.toThrow();
    configure({ SUBSCRIPTION_BUILDER_HMAC_KEY: key });
    oidc.mockRejectedValueOnce(new Error("synthetic-identity-error"));
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(builderCheckout(checkout)).rejects.toThrow("Membership payments are unavailable");
    expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-identity-error");
    expect(send).not.toHaveBeenCalled();
  });
  it("refuses a plaintext or swapped reply without another request", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let saved: unknown;
    send.mockImplementationOnce(async (_url, init) => {
      saved = sealMembershipReply({ url: portalUrl }, key, new Headers(init?.headers));
      return Response.json(saved);
    });
    expect(await builderPortal(portal)).toBe(portalUrl);
    send.mockResolvedValueOnce(Response.json(saved));
    await expect(builderPortal(portal)).rejects.toThrow("Membership payments are unavailable");
    send.mockResolvedValueOnce(Response.json({ url: portalUrl }));
    await expect(builderPortal(portal)).rejects.toThrow("Membership payments are unavailable");
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("rejects other destinations, HTML and upstream failures without disclosing the customer or response", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    send
      .mockImplementationOnce(reply({ ...hosted, url: "https://example.invalid/" }))
      .mockImplementationOnce(reply({ url: hosted.url }))
      .mockResolvedValueOnce(new Response("<p>synthetic upstream body</p>"))
      .mockResolvedValueOnce(Response.json({ detail: "synthetic upstream body" }, { status: 503 }));
    await expect(builderCheckout(checkout)).rejects.toThrow();
    await expect(builderPortal(portal)).rejects.toThrow();
    await expect(builderPortal(portal)).rejects.toThrow();
    await expect(customers().create({ email })).rejects.toThrow();
    for (const value of [
      email,
      key,
      "synthetic upstream body",
      "synthetic-production-identity",
      buyer.customerId,
    ])
      expect(JSON.stringify(warn.mock.calls)).not.toContain(value);
  });
});

describe("Apex checkout activation", () => {
  const active = {
    ...env,
    NEXT_PUBLIC_APP_URL: "https://egghead.io",
    EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
    EGGHEAD_SUBSCRIPTION_PRODUCT_ID: "egghead-pro",
    AUTH_DATABASE_URL: `mysql://login:synthetic@${host}`,
    AUTH_SECRET: "synthetic",
    SEND_EMAILS: "true",
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "synthetic@example.test",
    SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: "bpc_synthetic",
    SUBSCRIPTION_BUILDER_HMAC_KEY: "a".repeat(64),
    STRIPE_WEBHOOK_SECRET: "whsec_synthetic",
  };
  it.each(["AUTH_DATABASE_URL", "DATABASE_URL", "SUBSCRIPTION_WRITER_DATABASE_URL"] as const)(
    "treats an explicit MySQL default port in %s like an omitted port",
    (key) => {
      const withPort = (port: number) => ({
        ...active,
        [key]: active[key].replace("/egghead", `:${port}/egghead`),
      });
      expect(subscriptionCheckoutReady(withPort(3306))).toBe(true);
      expect(subscriptionCheckoutReady(withPort(3307))).toBe(false);
    },
  );
  it("admits the reviewed apex without the pilot flag and requires it on the pilot", () => {
    expect(subscriptionCheckoutReady(active)).toBe(true);
    const pilot = { ...active, NEXT_PUBLIC_APP_URL: env.NEXT_PUBLIC_APP_URL };
    expect(subscriptionCheckoutReady(pilot)).toBe(false);
    expect(subscriptionCheckoutReady({ ...pilot, EGGHEAD_LOGIN_ONLY_CANARY: "1" })).toBe(true);
  });
  it.each([
    { VERCEL_ENV: "preview" },
    { VERCEL_PROJECT_NAME: "beta-egghead" },
    { VERCEL_PROJECT_PRODUCTION_URL: "beta.egghead.io" },
    { EGGHEAD_RUNTIME: "beta" },
    { EGGHEAD_RUNTIME: "local" },
    { EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: " " },
    { AUTH_DATABASE_URL: undefined },
    { AUTH_DATABASE_URL: env.DATABASE_URL },
    { AUTH_DATABASE_URL: env.SUBSCRIPTION_WRITER_DATABASE_URL },
    { AUTH_DATABASE_URL: "mysql://login:synthetic@other.connect.psdb.cloud/egghead" },
    { SEND_EMAILS: "false" },
    { EGGHEAD_FREE_MODE: "1" },
    { EGGHEAD_RENEWAL_SEND_ENABLED: "true" },
    { EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: undefined },
    { EGGHEAD_SUBSCRIPTION_WRITER_ENABLED: undefined },
    { NEXT_PUBLIC_APP_URL: "https://egghead.io/" },
    { NEXT_PUBLIC_APP_URL: "https://beta.egghead.io" },
  ])("keeps unsafe or incomplete apex configuration closed %#", (override) => {
    expect(subscriptionCheckoutReady({ ...active, ...override })).toBe(false);
  });
});
