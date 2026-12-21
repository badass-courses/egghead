import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { getVercelOidcToken } from "@vercel/oidc";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import {
  verifyMembershipRequest,
  sealMembershipReply,
  MEMBER_PATH,
} from "@egghead/core/membership-request";
import { quoteTeam, teamOrderKey } from "@egghead/core/team-offer";
import { pinPaymentOrder } from "../../src/subscriptions/team-attempt";
import { hostedTeamCheckout, membershipCustomerMetadata } from "@egghead/core/membership-offer";
import {
  builderCheckout,
  builderSignupCheckout,
  builderTeamCheckout,
  teamCheckoutEnabled,
  teamCheckoutRequest,
  expireBuilderTeamCheckout,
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
  productionTeamWritesEnabled,
  teamWritesAllowed,
} from "../../src/subscriptions/write-policy";
import { teamEntryReady } from "../../src/subscriptions/team-review";
import {
  getStripeProvider,
  getMembershipStripeProvider,
  MembershipStripePaymentAdapter,
} from "../../src/coursebuilder/stripe-provider";
import { verifyTeamPurchase } from "../../src/subscriptions/team-fulfillment";
import { SubscriptionDataError } from "../../src/subscriptions/alerts";
import { paidTeam, testQuote } from "../../../../scripts/team-checkout-fixture";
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
    EGGHEAD_TEAM_CHECKOUT_ENABLED: undefined,
    EGGHEAD_TEAM_WRITES_ENABLED: undefined,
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
    expect(getMembershipStripeProvider()?.options.paymentsAdapter).toBeInstanceOf(
      MembershipStripePaymentAdapter,
    );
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
    for (const value of [undefined, "0", "true"]) {
      vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", value);
      expect(teamCheckoutEnabled()).toBe(false);
    }
    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "1");
    expect(teamCheckoutEnabled()).toBe(true);
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "0");
    expect(teamCheckoutEnabled()).toBe(false);
    vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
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
  it("keeps production team writes default-off unless EGGHEAD_TEAM_WRITES_ENABLED=1", () => {
    for (const value of [undefined, "", "0", "true", "yes"]) {
      configure({ EGGHEAD_TEAM_WRITES_ENABLED: value });
      expect(productionTeamWritesEnabled()).toBe(false);
      expect(teamWritesAllowed()).toBe(false);
      expect(() => assertTeamWritesAllowed()).toThrow("Team changes are closed");
    }
  });
  it("allows production team writes with EGGHEAD_TEAM_WRITES_ENABLED=1 even when team sales are paused", () => {
    configure({
      EGGHEAD_TEAM_WRITES_ENABLED: "1",
      EGGHEAD_TEAM_CHECKOUT_ENABLED: undefined,
      EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: undefined,
    });
    expect(productionTeamWritesEnabled()).toBe(true);
    expect(teamWritesAllowed()).toBe(true);
    expect(() => assertTeamWritesAllowed()).not.toThrow();
    expect(teamCheckoutEnabled()).toBe(false);
    expect(teamEntryReady()).toBe(false);

    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
    expect(teamWritesAllowed()).toBe(true);
    expect(teamCheckoutEnabled()).toBe(false);
    expect(teamEntryReady()).toBe(false);
  });
  it("enables team entry only when both EGGHEAD_TEAM_WRITES_ENABLED=1 and sales flags are ready", () => {
    configure({
      EGGHEAD_TEAM_WRITES_ENABLED: undefined,
      EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
      EGGHEAD_TEAM_CHECKOUT_ENABLED: "1",
      EGGHEAD_SUBSCRIPTION_PRODUCT_ID: "egghead-pro",
      AUTH_SECRET: "synthetic",
      AUTH_DATABASE_URL: `mysql://login:synthetic@${host}`,
      SEND_EMAILS: "true",
      POSTMARK_API_KEY: "synthetic",
      POSTMARK_FROM_EMAIL: "synthetic@example.test",
      SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: "bpc_synthetic",
      EGGHEAD_LOGIN_ONLY_CANARY: "1",
      SUBSCRIPTION_BUILDER_HMAC_KEY: "a".repeat(64),
    });
    expect(teamCheckoutEnabled()).toBe(true);
    expect(teamWritesAllowed()).toBe(false);
    expect(teamEntryReady()).toBe(false);

    vi.stubEnv("EGGHEAD_TEAM_WRITES_ENABLED", "1");
    expect(teamWritesAllowed()).toBe(true);
    expect(teamEntryReady()).toBe(true);

    vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
    expect(teamCheckoutEnabled()).toBe(false);
    expect(teamEntryReady()).toBe(false);
    expect(teamWritesAllowed()).toBe(true);
  });
  it.each([
    ["VERCEL_ENV", "preview"],
    ["EGGHEAD_RUNTIME", "beta"],
    ["VERCEL_PROJECT_NAME", "beta-egghead"],
    ["VERCEL_PROJECT_PRODUCTION_URL", "beta.egghead.io"],
    ["VERCEL_PROJECT_ID", "different"],
    ["EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", undefined],
    ["EGGHEAD_SUBSCRIPTION_WRITER_ENABLED", "0"],
    ["EGGHEAD_DB_READ_ONLY", "guard"],
    ["EGGHEAD_LOCAL_MEMBERSHIP", "true"],
    ["SUBSCRIPTION_WRITER_DATABASE_URL", env.DATABASE_URL],
    ["SUBSCRIPTION_WRITER_USERNAME", "not-buyer"],
    ["SUBSCRIPTION_STRIPE_READ_KEY", "rk_test_synthetic"],
  ])(
    "refuses EGGHEAD_TEAM_WRITES_ENABLED=1 when production writer prerequisite %s is %s",
    (name, value) => {
      configure({ EGGHEAD_TEAM_WRITES_ENABLED: "1", [name]: value });
      expect(teamWritesAllowed()).toBe(false);
      expect(() => assertTeamWritesAllowed()).toThrow();
    },
  );
  it("keeps local Docker team writes allowed with a Stripe test key even when EGGHEAD_TEAM_WRITES_ENABLED is unset", () => {
    configure({
      VERCEL_ENV: undefined,
      VERCEL: undefined,
      VERCEL_PROJECT_NAME: undefined,
      VERCEL_PROJECT_ID: undefined,
      EGGHEAD_RUNTIME: "local",
      EGGHEAD_SUBSCRIPTION_WRITER_ENABLED: undefined,
      EGGHEAD_TEAM_WRITES_ENABLED: undefined,
      DATABASE_URL: "mysql://root:root@127.0.0.1:3307/coursebuilder_test",
      STRIPE_SECRET_TOKEN: "sk_test_synthetic",
    });
    expect(teamWritesAllowed()).toBe(true);
    expect(() => assertTeamWritesAllowed()).not.toThrow();
  });

  it("expands customer, subscription, and line_items on MembershipStripePaymentAdapter.getCheckoutSession while staying read-only", async () => {
    configure();
    const provider = getMembershipStripeProvider();
    expect(provider?.options.paymentsAdapter).toBeInstanceOf(MembershipStripePaymentAdapter);
    const adapter = provider?.options.paymentsAdapter;
    if (!(adapter instanceof MembershipStripePaymentAdapter)) {
      throw new Error("Expected MembershipStripePaymentAdapter");
    }

    const http = Stripe.createFetchHttpClient(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        expect(request.method).toBe("GET");
        const url = new URL(request.url);
        expect(url.pathname).toBe("/v1/checkout/sessions/cs_live_synthetic");
        const expands = [...url.searchParams.entries()]
          .filter(([name]) => name === "expand[]" || /^expand\[\d+\]$/.test(name))
          .map(([, value]) => value);
        expect(expands).toEqual(["customer", "subscription", "line_items"]);
        return Response.json({ id: "cs_live_synthetic" });
      },
    );
    adapter.stripe = new Stripe("rk_live_synthetic", { httpClient: http, maxNetworkRetries: 0 });
    const retrieve = vi.spyOn(adapter.stripe.checkout.sessions, "retrieve");

    const session = await adapter.getCheckoutSession("cs_live_synthetic");
    expect(session.id).toBe("cs_live_synthetic");
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(retrieve).toHaveBeenCalledWith("cs_live_synthetic", {
      expand: ["customer", "subscription", "line_items"],
    });

    await expect(
      adapter.createCheckoutSession({
        mode: "subscription",
        line_items: [{ price: "price_annual", quantity: 2 }],
        success_url: "https://egghead-web.vercel.app/thanks",
        cancel_url: "https://egghead-web.vercel.app/pricing",
      }),
    ).rejects.toThrow("Start a membership on /pricing");
  });

  it("passes verifyTeamPurchase with MembershipStripePaymentAdapter.getCheckoutSession and fails without line_items expansion", async () => {
    const order = paidTeam(testQuote("annual", 2));
    const observedExpands: string[][] = [];
    const http = Stripe.createFetchHttpClient(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        const expands = [...url.searchParams.entries()]
          .filter(([name]) => name === "expand[]" || /^expand\[\d+\]$/.test(name))
          .map(([, value]) => value);
        observedExpands.push(expands);
        const wants = (field: string) =>
          expands.some((value) => value === field || value.startsWith(`${field}.`));
        if (url.pathname === `/v1/checkout/sessions/${order.session.id}`) {
          return Response.json({
            ...order.session,
            customer: wants("customer") ? order.customer : order.customer.id,
            subscription: wants("subscription") ? order.subscription : order.subscription.id,
            invoice: wants("invoice") ? order.invoice : order.invoice.id,
            ...(wants("line_items") ? { line_items: order.expanded.line_items } : {}),
          });
        }
        throw new Error(`Unexpected Stripe path: ${url.pathname}`);
      },
    );
    const stripe = new Stripe("sk_test_synthetic", { httpClient: http, maxNetworkRetries: 0 });
    const adapter = new MembershipStripePaymentAdapter({
      stripeToken: "sk_test_synthetic",
      stripeWebhookSecret: "whsec_synthetic",
    });
    adapter.stripe = stripe;

    const expanded = await adapter.getCheckoutSession(order.session.id);
    expect(observedExpands).toEqual([["customer", "subscription", "line_items"]]);
    expect(expanded.invoice).toBe(order.invoice.id);
    expect(
      verifyTeamPurchase(order.signed, order.snapshot, { ...expanded, invoice: order.invoice }),
    ).toMatchObject({
      email: order.customer.email,
      currentQuantity: 2,
    });

    const withoutLineItems = await stripe.checkout.sessions.retrieve(order.session.id, {
      expand: ["customer", "subscription"],
    });
    expect("line_items" in withoutLineItems).toBe(false);
    try {
      verifyTeamPurchase(order.signed, order.snapshot, {
        ...withoutLineItems,
        invoice: order.invoice,
      });
      throw new Error("Expected verifyTeamPurchase to reject missing line_items");
    } catch (error) {
      expect(error).toBeInstanceOf(SubscriptionDataError);
      expect(error instanceof SubscriptionDataError ? error.code : null).toBe(
        "checkout-buyer-unverified",
      );
    }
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
  it.each([true, false])(
    "team checkout verifies signed responses against Stripe and keeps expiry available (signed in %s)",
    async (signedIn) => {
      const quote = quoteTeam(
        { interval: "annual", quantity: 5 },
        { mode: "live", country: "US", pinnedPrice: "price_annual" },
      );
      if (!quote) throw new Error("Missing quote");
      const attempt = {
        intentId: order.attempt,
        userId: signedIn ? buyer.userId : null,
        identityHmac: "synthetic",
        attempt: 1,
        startedAt: new Date(),
        pin: pinPaymentOrder({ kind: "team", quote }, order.attempt),
      };
      const start = {
        buyer: signedIn ? order : { email },
        attempt,
        requestOrigin: env.NEXT_PUBLIC_APP_URL,
      };
      const input = {
        ...teamCheckoutRequest(start),
        expiresAt: Math.floor(Date.now() / 1000) + 1860,
      };
      const params = hostedTeamCheckout(input, buyer.customerId);
      const price = {
        id: quote.pinnedPrice,
        product: env.EGGHEAD_PRO_PRODUCT,
        type: "recurring",
        billing_scheme: "tiered",
        tiers_mode: "volume",
        unit_amount: null,
        livemode: true,
        currency: "usd",
        transform_quantity: null,
        recurring: { interval: "year", interval_count: 1, usage_type: "licensed" },
      };
      const amounts = {
        amount_subtotal: quote.totalCents,
        amount_total: quote.totalCents,
        currency: "usd",
      };
      const row = {
        ...hosted,
        ...params,
        ...amounts,
        created: input.expiresAt - 1800,
        status: "open",
        payment_status: "unpaid",
        total_details: { amount_shipping: null, amount_discount: 0, amount_tax: 0 },
        line_items: {
          has_more: false,
          data: [{ ...amounts, amount_discount: 0, price, quantity: 5 }],
        },
      };
      const retrieve = vi.fn().mockResolvedValue(row);
      const mapping = vi.fn().mockResolvedValue({
        userId: buyer.userId,
        identifier: buyer.customerId,
        status: 1,
        merchantAccountId: "merchant",
      });
      const services = {
        configuration: { live: true },
        adapter: { getMerchantCustomerForUserId: mapping },
        payments: {
          stripe: {
            checkout: { sessions: { retrieve } },
            customers: { retrieve: vi.fn().mockResolvedValue(customer) },
          },
        },
      };
      vi.doMock("../../src/subscriptions/database", () => ({ getMembershipDatabase: () => ({}) }));
      vi.doMock("../../src/subscriptions/team-attempt-store", () => ({
        pinTeamExpiry: async () => input.expiresAt,
        personalOrgId: () => order.organizationId,
      }));
      vi.doMock("../../src/subscriptions/catalog", () => ({
        getMembershipServices: () => services,
        getActiveMembershipProduct: async () => ({ prices: [{ id: quote.localPrice }] }),
      }));
      vi.doMock("../../src/subscriptions/volume-price", () => ({
        resolveProPrice: async () => ({
          stripePrice: price,
          merchantProduct: { merchantAccountId: "merchant" },
        }),
      }));
      vi.doMock("../../src/subscriptions/checkout", () => ({
        verifyHostedMembershipPrice: async () => ({}),
      }));
      vi.doMock("../../src/signup/native-signup-runtime", () => ({
        nativeSignupStartAvailable: () => process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] === "1",
        signupIdentityHmac: async () => attempt.identityHmac,
      }));
      configure({
        EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
        EGGHEAD_SUBSCRIPTION_PRODUCT_ID: "egghead-pro",
        AUTH_SECRET: "synthetic",
        AUTH_DATABASE_URL: `mysql://login:synthetic@${host}`,
        SEND_EMAILS: "true",
        POSTMARK_API_KEY: "synthetic",
        POSTMARK_FROM_EMAIL: "synthetic@example.test",
        SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: "bpc_synthetic",
        EGGHEAD_LOGIN_ONLY_CANARY: "1",
        SUBSCRIPTION_BUILDER_HMAC_KEY: key,
        EGGHEAD_TEAM_CHECKOUT_ENABLED: undefined,
        EGGHEAD_NATIVE_SIGNUP_ENABLED: undefined,
      });
      await expect(builderTeamCheckout(start)).rejects.toThrow();
      vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "1");
      if (!signedIn) await expect(builderTeamCheckout(start)).rejects.toThrow();
      vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", "1");
      await expect(
        builderTeamCheckout({ ...start, requestOrigin: "https://wrong.invalid" }),
      ).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      if (signedIn) {
        mapping.mockResolvedValueOnce(null);
        await expect(builderTeamCheckout(start)).rejects.toThrow();
        expect(send).not.toHaveBeenCalled();
      }
      const opened = {
        ...hosted,
        customerId: buyer.customerId,
        expires_at: input.expiresAt,
        orderKey: input.orderKey,
      };
      send.mockImplementation(reply(opened));
      const expected = {
        ...opened,
        observation: { quantity: 5, totalCents: quote.totalCents, expiresAt: input.expiresAt },
      };
      expect(await builderTeamCheckout(start)).toMatchObject(expected);
      expect(await builderTeamCheckout({ ...start, sessionId: hosted.id })).toMatchObject(expected);
      const apex = "https://egghead.io";
      vi.stubEnv("NEXT_PUBLIC_APP_URL", apex);
      expect(await builderTeamCheckout({ ...start, requestOrigin: apex })).toMatchObject(expected);
      const apexCall = send.mock.calls.at(-1);
      if (!apexCall) throw new Error("Missing apex team request");
      const verified = await verifyMembershipRequest(new Request(...apexCall), MEMBER_PATH, key);
      expect(verified?.input).toMatchObject({ action: input.action, apex: true });
      vi.stubEnv("NEXT_PUBLIC_APP_URL", start.requestOrigin);
      retrieve.mockResolvedValueOnce({ ...row, amount_total: 1 });
      await expect(builderTeamCheckout(start)).rejects.toThrow();
      send.mockImplementationOnce(reply(hosted));
      await expect(builderTeamCheckout(start)).rejects.toThrow();
      vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", undefined);
      vi.stubEnv("EGGHEAD_PRO_ANNUAL_PRICE", "price_rotated");
      vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", undefined);
      vi.stubEnv("EGGHEAD_NATIVE_SIGNUP_ENABLED", undefined);
      const terms = { sessionId: hosted.id, quote, quantity: 5, orderKey: teamOrderKey(quote) };
      const cleanup = signedIn
        ? { ...terms, ...order, action: "expire-team-checkout" as const }
        : {
            ...terms,
            customerId: buyer.customerId,
            signupIntentId: attempt.intentId,
            action: "expire-team-signup-checkout" as const,
          };
      send.mockReset().mockImplementation(reply({ status: "expired" }));
      await expect(expireBuilderTeamCheckout(cleanup)).rejects.toThrow();
      retrieve.mockResolvedValueOnce({ ...row, status: "expired", url: null });
      expect(await expireBuilderTeamCheckout(cleanup)).toBe("expired");
      const call = send.mock.calls[0];
      if (!call) throw new Error("Missing signed request");
      const signed = await verifyMembershipRequest(new Request(...call), MEMBER_PATH, key);
      expect(signed?.input).toEqual(cleanup);
      await expect(expireBuilderTeamCheckout({ ...cleanup, quantity: 1 })).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(2);
    },
  );
  afterEach(() => {
    vi.doUnmock("../../src/subscriptions/team-attempt-store");
    vi.doUnmock("../../src/subscriptions/database");
    vi.doUnmock("../../src/subscriptions/catalog");
    vi.doUnmock("../../src/subscriptions/volume-price");
    vi.doUnmock("../../src/subscriptions/checkout");
    vi.doUnmock("../../src/signup/native-signup-runtime");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("signs the expected apex for checkout and portal without supplying a URL", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.io");
    const adopted = { ...portal, action: "adopted-portal", flow: "cancel" } as const;
    send
      .mockImplementationOnce(reply(hosted))
      .mockImplementationOnce(reply({ url: portalUrl }))
      .mockImplementationOnce(reply({ url: portalUrl }));
    await builderCheckout(checkout);
    await builderPortal(portal);
    await builderPortal(adopted);
    const verified = await Promise.all(
      send.mock.calls.map(([url, init]) =>
        verifyMembershipRequest(new Request(url, init), MEMBER_PATH, key),
      ),
    );
    expect(verified.map((row) => row?.input)).toEqual([
      { ...checkout, apex: true },
      { ...portal, apex: true },
      { ...adopted, apex: true },
    ]);
  });

  it("preserves the signed guest debit refusal without accepting an unsigned reply", async () => {
    const request = {
      action: "signup-checkout",
      email,
      signupIntentId: order.attempt,
      attempt: 1,
      priceId: checkout.priceId,
      stripePriceId: checkout.stripePriceId,
      country: checkout.country,
    } as const;
    const refusal = { kind: "refused", reason: "debit-balance" };
    send.mockImplementationOnce(reply(refusal)).mockResolvedValueOnce(Response.json(refusal));
    expect(await builderSignupCheckout(request)).toEqual(refusal);
    await expect(builderSignupCheckout(request)).rejects.toThrow(
      "Membership payments are unavailable",
    );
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
  // Web may deploy before the builder: an older builder answers a cancel flow it
  // doesn't know with 400. That must surface as unavailable, never as a portal.
  it("treats a builder 400 for the cancel flow as unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    send.mockResolvedValueOnce(new Response(null, { status: 400 }));
    await expect(builderPortal({ ...portal, flow: "cancel" })).rejects.toThrow(
      "Membership payments are unavailable",
    );
    send.mockResolvedValueOnce(new Response(null, { status: 400 }));
    await expect(
      builderPortal({ ...portal, action: "adopted-portal", flow: "cancel" }),
    ).rejects.toThrow("Membership payments are unavailable");
    expect(send).toHaveBeenCalledTimes(2);
    warn.mockRestore();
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
  it.each([undefined, "false", "true"])(
    "keeps sales open with renewal sending %s and separate database users",
    (flag) => {
      const sales = {
        ...active,
        VERCEL_PROJECT_NAME: "egghead-web",
        EGGHEAD_RENEWAL_SEND_ENABLED: flag,
        RENEWAL_DATABASE_URL: `mysql://renewal:synthetic@${host}`,
      };
      expect(subscriptionCheckoutReady(sales)).toBe(true);
      const shared = { ...sales, RENEWAL_DATABASE_URL: `mysql://buyer:other@${host}` };
      expect(() => subscriptionWriterOptions(shared)).toThrow("Membership writer configuration");
      expect(subscriptionCheckoutReady(shared)).toBe(false);
    },
  );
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
    { EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: undefined },
    { EGGHEAD_SUBSCRIPTION_WRITER_ENABLED: undefined },
    { NEXT_PUBLIC_APP_URL: "https://egghead.io/" },
    { NEXT_PUBLIC_APP_URL: "https://beta.egghead.io" },
  ])("keeps unsafe or incomplete apex configuration closed %#", (override) => {
    expect(subscriptionCheckoutReady({ ...active, ...override })).toBe(false);
  });
});
