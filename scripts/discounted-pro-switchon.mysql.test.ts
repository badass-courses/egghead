// Opt in with SUBSCRIPTION_MYSQL_URL pointing at a disposable loopback *_test.
// TSX_TSCONFIG_PATH=apps/web/tsconfig.json node --import tsx --test scripts/discounted-pro-switchon.mysql.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";
import { mock, test, type TestContext } from "node:test";
import { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import { z } from "zod";
import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { completedSubscriptionCheckout } from "./subscription-checkout-fixture";
import { installProFixture, proFixturePrice, proFixtureProduct } from "./subscription-pro-fixture";
import { offers } from "./discounted-pro-offers";
import { seedDiscounts } from "./discounted-pro-rows";
import { expectedRenewalCents } from "../packages/discounts/catalog-check";

const url = process.env["SUBSCRIPTION_MYSQL_URL"];
const runtime = process.env["EGGHEAD_RUNTIME"];
if (!url || (runtime && runtime !== "local"))
  throw new Error("Expected local SUBSCRIPTION_MYSQL_URL");
const { assertLocalDockerDatabaseUrl, getEggheadMysqlPool } =
  await import("../apps/web/src/db/local-docker");
const target = assertLocalDockerDatabaseUrl(url);
if (
  target.url.protocol !== "mysql:" ||
  target.url.search ||
  target.url.hash ||
  target.host !== "127.0.0.1" ||
  !/^[a-z0-9_]+_test$/.test(target.database)
)
  throw new Error("Expected a disposable loopback MySQL *_test database");

const origin = "http://localhost:3008";
const secret = "synthetic-webhook-secret";
Object.assign(process.env, {
  EGGHEAD_RUNTIME: "local",
  DATABASE_URL: url,
  NEXT_PUBLIC_APP_URL: origin,
  STRIPE_SECRET_TOKEN: "sk_test_synthetic",
  STRIPE_WEBHOOK_SECRET: secret,
  EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic-fixture-key",
  EGGHEAD_LOCAL_MEMBERSHIP: "true",
  EGGHEAD_SUBSCRIPTION_PRODUCT_ID: PRO_PRODUCT,
});
const pool = getEggheadMysqlPool();
const [versions] = await pool.query("SELECT VERSION() AS version");
assert.match(
  z.array(z.object({ version: z.string() })).parse(versions)[0]?.version ?? "",
  /^8\.0\.37\b/,
);
execFileSync(
  "pnpm",
  ["exec", "drizzle-kit", "push", "--config=test/subscription-drizzle.config.ts"],
  {
    cwd: new URL("../apps/web/", import.meta.url),
    timeout: 120000,
    stdio: "ignore",
  },
);
await pool.query(
  readFileSync(new URL("sql/erasure-suppression.sql", import.meta.url), "utf8").replace(
    "CREATE TABLE ",
    "CREATE TABLE IF NOT EXISTS ",
  ),
);
await pool.query(
  "INSERT IGNORE INTO egghead_MerchantAccount (id,label,identifier,status) VALUES ('it-preview','stripe-local-membership','it-preview-stripe',1)",
);
await installProFixture(pool);

// Stop an unmocked SDK method before it can contact a provider.
const offline = () => assert.fail("Unexpected network call");
mock.method(https, "request", offline);
mock.method(globalThis, "fetch", offline);
const { createMembershipCheckout } = await import("../apps/web/src/subscriptions/checkout");
const { loadDiscounts } = await import("../apps/web/src/subscriptions/discount-catalog");
const { displayDiscount } = await import("../apps/web/src/subscriptions/discount-pricing");
const { handleMembershipWebhook } =
  await import("../apps/web/src/subscriptions/membership-webhook");
const { inngest } = await import("../apps/web/src/inngest/client");
const { runCheckoutCreation } = await import("../apps/web/src/inngest/stripe-subscription");
const { hasCheckoutSeat } = await import("../apps/web/src/subscriptions/status");
const { hasCheckoutReceipt } = await import("../apps/web/src/subscriptions/checkout-receipts");
const { evaluateContentAccessForUser } = await import("../apps/web/src/access/evaluate");
const { stripe } = new StripePaymentAdapter({
  stripeToken: "sk_test_synthetic",
  stripeWebhookSecret: secret,
});

// Checkout, delivery and reconciliation each construct their own adapter.
function stub(
  t: TestContext,
  resource: object,
  method: "retrieve" | "create" | "expire",
  reply: (id: unknown, options: unknown) => unknown,
) {
  const prototype: unknown = Object.getPrototypeOf(resource);
  assert.ok(prototype && typeof prototype === "object");
  const descriptor = Object.getOwnPropertyDescriptor(prototype, method);
  assert.ok(descriptor);
  Object.defineProperty(prototype, method, {
    ...descriptor,
    value: async (id: unknown, options: unknown) => reply(id, options),
  });
  t.after(() => {
    Object.defineProperty(prototype, method, descriptor);
  });
}

type Offer = (typeof offers)[number];
const stamp = z.record(z.string(), z.string());
async function exercise(
  t: TestContext,
  offer: Offer,
  scenario: "card" | "credit" | "full-credit" | "debit" | "short" | "swap",
) {
  const { row, country, first, subtotal } = offer;
  const { interval, duration, amount } = row;
  const now = Math.floor(Date.now() / 1000);
  // Match Stripe's calendar billing dates, including short months.
  const afterMonths = (months: number) => {
    const date = new Date(now * 1000);
    const day = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + months + 1, 0);
    date.setUTCDate(Math.min(day, date.getUTCDate()));
    return date.getTime() / 1000;
  };
  const renewalDate = afterMonths({ monthly: 1, quarterly: 3, annual: 12 }[interval]);
  const key = randomUUID();
  const user = { id: "buyer-" + key, email: key + "@example.test" };
  await pool.query("INSERT INTO egghead_User (id,email,emailVerified) VALUES (?,?,NOW())", [
    user.id,
    user.email,
  ]);
  const access = () =>
    evaluateContentAccessForUser({
      userId: user.id,
      legacyRailsPlaylistId: 42,
      requestCountry: country,
    });
  const price = proFixturePrice(interval);
  const customer = { id: "cus_" + key, email: user.email, livemode: false, metadata: {} };
  const subscription = {
    id: "sub_" + key,
    object: "subscription",
    created: now,
    customer: customer.id,
    livemode: false,
    status: "active",
    metadata: {},
    discounts: duration.kind === "once" ? [] : ["discount"],
    items: { data: [{ id: "si_" + key, quantity: 1, price, current_period_end: renewalDate }] },
  };
  const coupon = {
    id: row.coupon,
    valid: true,
    livemode: false,
    redeem_by: null,
    applies_to: { products: [price.product] },
    currency: amount.amountOffCents ? "usd" : null,
    amount_off: amount.amountOffCents ?? null,
    percent_off: amount.percentOff ?? null,
    duration: duration.kind,
    duration_in_months: duration.kind === "repeating" ? duration.months : null,
  };
  const balance =
    scenario === "full-credit"
      ? -first - 50
      : scenario === "credit"
        ? -100
        : scenario === "debit"
          ? 100
          : 0;
  const invoice = {
    id: "in_" + key,
    customer: customer.id,
    subscription: subscription.id,
    livemode: false,
    currency: "usd",
    billing_reason: "subscription_create",
    status: "paid",
    subtotal,
    total: first,
    amount_remaining: 0,
    starting_balance: balance,
    ending_balance: Math.min(0, first + balance),
    amount_paid: Math.max(0, first + balance) - (scenario === "short" ? 1 : 0),
    discounts: [
      {
        id: "discount",
        coupon,
        promotion_code: null,
        subscription: subscription.id,
        end: duration.kind === "repeating" ? afterMonths(duration.months) : null,
      },
    ],
    total_discount_amounts: [{ discount: "discount", amount: subtotal - first }],
  };
  const session = {
    ...completedSubscriptionCheckout.data.object,
    id: "cs_" + key,
    created: now,
    customer: customer.id,
    subscription: subscription.id,
    invoice: invoice.id,
    client_reference_id: user.id,
    metadata: {} as Record<string, string>,
    payment_method_types: ["card"],
    payment_status: invoice.amount_paid === 0 ? "no_payment_required" : "paid",
    amount_subtotal: subtotal,
    amount_total: first,
    total_details: { amount_discount: subtotal - first, amount_shipping: 0, amount_tax: 0 },
  };
  let created = 0;
  let invoiceReads = 0;
  let sessionReads = 0;
  let expirations = 0;
  const alerts = t.mock.method(console, "error", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "debug", () => {});
  stub(t, stripe.prices, "retrieve", () => price);
  stub(t, stripe.products, "retrieve", () => proFixtureProduct);
  stub(t, stripe.coupons, "retrieve", (id, options) => {
    assert.equal(id, row.coupon);
    assert.deepEqual(options, { expand: ["applies_to"] });
    return coupon;
  });
  stub(t, stripe.customers, "create", (params) => {
    customer.metadata = z.object({ metadata: stamp }).parse(params).metadata;
    return customer;
  });
  stub(t, stripe.customers, "retrieve", () => customer);
  stub(t, stripe.events, "retrieve", (id) => ({ id, created: now }));
  stub(t, stripe.subscriptions, "retrieve", () => subscription);
  stub(t, stripe.invoices, "retrieve", (id, options) => {
    assert.equal(id, invoice.id);
    assert.deepEqual(options, { expand: ["discounts"] });
    invoiceReads++;
    return invoice;
  });
  stub(t, stripe.checkout.sessions, "create", (params) => {
    created++;
    const request = z
      .object({
        customer: z.literal(customer.id),
        client_reference_id: z.literal(user.id),
        mode: z.literal("subscription"),
        payment_method_types: z.tuple([z.literal("card")]),
        line_items: z.tuple([z.object({ price: z.literal(price.id), quantity: z.literal(1) })]),
        discounts: z.tuple([z.object({ coupon: z.literal(row.coupon) })]),
        metadata: stamp,
        subscription_data: z.object({ metadata: stamp }),
      })
      .parse(params);
    session.metadata = request.metadata;
    subscription.metadata = request.subscription_data.metadata;
    assert.deepEqual(subscription.metadata, session.metadata);
    const terms = { ...row, country, subtotal, total: first };
    assert.deepEqual(JSON.parse(request.metadata["egghead_discount"] ?? "null"), terms);
    assert.equal(expectedRenewalCents(terms), offer.renewal);
    return {
      ...session,
      status: "open",
      url: "https://checkout.example.test",
      expires_at: now + 3600,
    };
  });
  stub(t, stripe.checkout.sessions, "retrieve", (id) => {
    assert.equal(id, session.id);
    sessionReads++;
    return { ...session, customer, subscription };
  });
  stub(t, stripe.checkout.sessions, "expire", () => {
    expirations++;
  });

  process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] = "1";
  process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"] = "1";
  await seedDiscounts(pool, "it-preview", [{ ...row, plans: [interval] }]);
  const quote = displayDiscount(offer.query, interval, country, await loadDiscounts());
  assert.ok(quote && quote !== "unavailable");
  assert.equal(quote.total, first);
  const order = {
    user,
    productId: PRO_PRODUCT,
    priceId: PRO_PRODUCT + "-" + interval,
    quantity: 1,
    country,
    requestOrigin: origin,
    offer: "individual",
    quotedCents: String(first),
    discount: { selection: quote.selection, key: quote.key },
  };
  assert.equal((await access()).granted, false);
  assert.equal((await createMembershipCheckout(order)).status, "ready");
  if (scenario === "swap") {
    // A second tab removes the coupon while payment has completed but the
    // original signed event hasn't reached the worker yet.
    assert.deepEqual(
      await createMembershipCheckout({
        ...order,
        discount: undefined,
        quotedCents: String(subtotal),
      }),
      { status: "refused", reason: "checkout-pending" },
    );
    assert.equal(sessionReads, 1);
    assert.equal(expirations, 0);
  }
  assert.equal(created, 1);
  assert.equal((await access()).granted, false);
  delete process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"];
  await seedDiscounts(pool, "it-preview", []);
  delete process.env["EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED"];

  const body = JSON.stringify({
    ...completedSubscriptionCheckout,
    id: "evt_" + key,
    created: now,
    object: "event",
    livemode: false,
    data: { object: session },
  });
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret });
  const published = t.mock.method(inngest, "send", async () => ({ ids: ["fixture"] }));
  const response = await handleMembershipWebhook(
    new Request(origin + "/api/stripe/subscriptions", {
      method: "POST",
      headers: { "stripe-signature": signature },
      body,
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(published.mock.callCount(), 1);
  const event = z
    .object({ data: z.object({ stripeEvent: z.unknown() }) })
    .parse(published.mock.calls[0]?.arguments[0]).data.stripeEvent;
  let announcements = 0;
  const steps: Parameters<typeof runCheckoutCreation>[1] = {
    run: async (_name, work, ...args) => JSON.parse(JSON.stringify(await work(...args))),
    sendEvent: async () => {
      announcements++;
      return { ids: ["fixture"] };
    },
    waitForEvent: async () => assert.fail("Unexpected wait"),
  };
  const result = await runCheckoutCreation(event, steps, "first");
  assert.equal(invoiceReads, 1);
  const held = scenario === "debit" || scenario === "short";
  assert.equal(await hasCheckoutReceipt("access-alarm", session.id), held);
  if (held) {
    assert.deepEqual(result, { status: "skipped", reason: "checkout-offer-mismatch" });
    const logs = alerts.mock.calls.map((call) => String(call.arguments[0]));
    assert.ok(logs.some((line) => line.includes("alert=paid-checkout-without-access")));
    assert.ok(
      logs.some(
        (line) => line.includes("reason=checkout-offer-mismatch") && line.includes("alert=true"),
      ),
    );
    assert.equal((await access()).granted, false);
    assert.equal(announcements, 0);
    return;
  }
  assert.ok(result?.status === "active" && result.subscriptionId);
  assert.equal(await hasCheckoutSeat(user.id, result.subscriptionId, subscription.id), true);
  const lesson = await access();
  assert.equal(lesson.granted, true);
  assert.deepEqual(lesson.sourceTypes, ["stripe_subscription"]);
  await runCheckoutCreation(event, steps, "replay");
  assert.equal(announcements, 1);
}
// The resource stubs and environment belong to this file's isolated process.
await test("Discounted Pro on disposable MySQL", { concurrency: 1 }, async (suite) => {
  suite.after(() => pool.end());
  const scenarios = ["card", "credit", "full-credit", "debit", "short", "swap"] as const;
  await Promise.all(
    offers.flatMap((offer) =>
      scenarios.map((scenario) =>
        suite.test(offer.row.interval + " " + offer.row.coupon + " " + scenario, (t) =>
          exercise(t, offer, scenario),
        ),
      ),
    ),
  );
});
