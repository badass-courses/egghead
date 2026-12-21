// Run with pnpm subscription:team-proof:mysql-test on an empty loopback *_test
// schema. Builder accepts only live-shaped orders. Fake that environment and
// intercept both HTTP transports, keeping the real SQL writer on local MySQL.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import Stripe from "stripe";
import { MembershipStripePaymentAdapter } from "../src/coursebuilder/stripe-provider";
import { getMembershipBillingSummary } from "../src/subscriptions/billing";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { checkoutSubscriptionId } from "../src/subscriptions/checkout-row";
import * as runtime from "../src/runtime";
import { MEMBERSHIP_ORIGIN, PORTAL_LABEL, proSeatCents } from "@egghead/core/membership-offer";
import { MEMBER_PATH } from "@egghead/core/membership-request";
import { quoteTeam, type TeamQuoteV1 } from "@egghead/core/team-offer";
import { handleMembershipRequest } from "../../builder-egghead/src/server/membership/requests";
import { paidTeam } from "../../../scripts/team-checkout-fixture";
import { proFixtureProduct, proFixturePrice } from "../../../scripts/subscription-pro-fixture";
import { assertLocalDockerDatabaseUrl, getEggheadMysqlPool } from "../src/db/local-docker";
import { closeEggheadDatabase } from "../src/db/adapter";
import { signupIdentityHmac } from "../src/signup/native-signup-runtime";
import { issueSignupCheckoutLink } from "../src/signup/native-signup-intent-store";
import { ConsumedSignupLink } from "../src/server/login-only-token";
import { issueSignInLink } from "../src/signup/signin-link";
import { getBillingSubscriptionForUser, hasCheckoutSeat } from "../src/subscriptions/status";
import {
  welcomeAnnouncedSignup,
  sendNativeSignupWelcome,
  userEmailById,
} from "../src/signup/native-signup-welcome";
import {
  checkoutAnnouncer,
  handleCheckoutSessionCompleted,
} from "../src/inngest/stripe-subscription";
import {
  builderTeamCheckout,
  expireBuilderTeamCheckout,
} from "../src/subscriptions/builder-payments";
import { getMembershipDatabase } from "../src/subscriptions/database";
import { handleMembershipWebhook } from "../src/subscriptions/membership-webhook";
import { ensurePersonalOrganization } from "../src/subscriptions/personal-organization";
import { createSubscriptionStore } from "../src/subscriptions/store";
import { normalizeStripeBillingSnapshot } from "../src/subscriptions/stripe-billing";
import { getOwnedTeamSubscription } from "../src/subscriptions/team";
import { paymentKeys } from "../src/subscriptions/team-attempt";
import {
  advancePaymentAttempt,
  reservePaymentAttempt,
} from "../src/subscriptions/team-attempt-store";
import { fulfillTeamCheckout } from "../src/subscriptions/team-checkout-store";
import { teamCheckoutReady } from "../src/subscriptions/team-checkout-readback";
import { verifyTeamPurchase } from "../src/subscriptions/team-fulfillment";
import { SubscriptionDataError } from "../src/subscriptions/alerts";
import { assertEggheadSubscriptionTenant } from "../src/subscriptions/tenant";

const fixture = vi.hoisted(() => ({
  services: vi.fn(),
  provider: vi.fn(),
  product: vi.fn(),
  send: vi.fn(),
  subscription: vi.fn(),
}));
vi.mock("../src/db/auth-database", () => ({
  getAuthMysqlPool: () => {
    localOnly();
    return getEggheadMysqlPool();
  },
}));
vi.mock("@vercel/oidc", () => ({ getVercelOidcToken: async () => "fixture" }));
vi.mock("../src/subscriptions/production", () => ({
  productionWriterRequested: () => true,
  subscriptionWriterOptions: () => {
    localOnly();
  },
}));
vi.mock("../src/subscriptions/catalog", () => ({
  getMembershipServices: fixture.services,
  getActiveMembershipProduct: fixture.product,
}));
vi.mock("@egghead/core/egghead-catalogue", () => ({
  EGGHEAD_STRIPE_CATALOGUE: { products: ["prod_syntheticPro"], prices: [] },
}));
vi.mock("../src/signup/native-signup-runtime", async (original) => ({
  ...(await original<object>()),
  nativeSignupStartAvailable: () => true,
}));
vi.mock("../src/coursebuilder/stripe-provider", async (original) => ({
  ...(await original<object>()),
  getMembershipStripeProvider: fixture.provider,
  retrieveEggheadStripeSubscription: fixture.subscription,
}));
vi.mock("../src/inngest/client", async (original) => {
  const client = await original<typeof import("../src/inngest/client")>();
  vi.spyOn(client.inngest, "send").mockImplementation(fixture.send);
  return client;
});

function localOnly() {
  const url = process.env["SUBSCRIPTION_MYSQL_URL"];
  assert.ok(url && url === process.env["DATABASE_URL"]);
  const target = assertLocalDockerDatabaseUrl(url);
  assert.ok(target.runtime === "local" && target.database.endsWith("_test"));
}
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", process.env["SUBSCRIPTION_MYSQL_URL"]);
  vi.stubEnv("EGGHEAD_RUNTIME", "local");
  localOnly();
});
afterAll(async () => {
  await closeEggheadDatabase();
  vi.unstubAllEnvs();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type Order = ReturnType<typeof paidTeam>;
function transport(order: Order, keys: ReturnType<typeof paymentKeys>) {
  const { session, customer, line, subscription, invoice } = order;
  const price = line.price;
  const product = { ...proFixtureProduct, livemode: true };
  const calls: string[] = [];
  let status: "open" | "expired" | "complete" = "open";
  let expires = 0;
  const http = Stripe.createFetchHttpClient(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname;
      const form = new URLSearchParams(await request.text());
      const expandSource = request.method === "GET" ? url.searchParams : form;
      const expands = [...expandSource.entries()]
        .filter(([name]) => name === "expand[]" || /^expand\[\d+\]$/.test(name))
        .map(([, value]) => value);
      const wantsExpand = (field: string) =>
        expands.some((value) => value === field || value.startsWith(field + "."));
      calls.push(request.method + " " + path);
      if (path === "/v1/billing_portal/configurations/bpc_fixture")
        return Response.json({
          id: "bpc_fixture",
          is_default: false,
          active: true,
          livemode: true,
          metadata: { egghead_portal: PORTAL_LABEL },
          default_return_url: MEMBERSHIP_ORIGIN + "/profile",
          features: {
            invoice_history: { enabled: false },
            customer_update: { enabled: false },
            subscription_update: { enabled: false },
            payment_method_update: { enabled: true },
            subscription_cancel: {
              enabled: true,
              mode: "at_period_end",
              proration_behavior: "none",
            },
          },
        });
      if (path === "/v1/prices/" + price.id) return Response.json(price);
      if (path === "/v1/products/" + product.id) return Response.json(product);
      if (path === "/v1/customers") {
        expect(request.headers.get("idempotency-key")).toBe(keys.customer);
        expect(form.get("email") === customer.email).toBe(true);
        return Response.json(customer);
      }
      if (path === "/v1/customers/" + customer.id) return Response.json(customer);
      if (path === "/v1/subscriptions") return Response.json({ data: [], has_more: false });
      if (path === "/v1/subscriptions/" + subscription.id)
        return Response.json({ ...subscription, latest_invoice: invoice.id });
      if (path === "/v1/invoices/" + invoice.id)
        return Response.json({
          ...invoice,
          invoice_pdf: "https://invoice.example.invalid/" + invoice.id,
        });
      const lookup = "/v1/checkout/sessions/" + session.id;
      if (path === "/v1/checkout/sessions") {
        const thanks = "userId" in session.metadata ? "/thanks/subscription" : "/signup/thanks";
        expect(form.get("success_url")).toBe(
          MEMBERSHIP_ORIGIN + thanks + "?session_id={CHECKOUT_SESSION_ID}",
        );
        expect(new URL(form.get("cancel_url") ?? "").origin).toBe(MEMBERSHIP_ORIGIN);
        expect(request.headers.get("idempotency-key")).toBe(keys.checkout);
        expect(form.get("customer")).toBe(customer.id);
        expect(form.get("client_reference_id")).toBe(session.client_reference_id);
        expect(form.get("line_items[0][price]")).toBe(price.id);
        expect(form.get("line_items[0][quantity]")).toBe(String(line.quantity));
        for (const [name, value] of Object.entries(session.metadata)) {
          expect(form.get("metadata[" + name + "]")).toBe(value);
          expect(form.get("subscription_data[metadata][" + name + "]")).toBe(value);
        }
        expires = Number(form.get("expires_at"));
      } else if (path === lookup + "/expire") {
        expect(request.headers.get("idempotency-key")).toBe("egghead-team-expire:" + session.id);
        status = "expired";
      } else if (path !== lookup) throw new Error("Unexpected Stripe request");
      if (status === "complete") {
        return Response.json({
          ...session,
          customer: wantsExpand("customer") ? customer : customer.id,
          subscription: wantsExpand("subscription") ? subscription : subscription.id,
          invoice: wantsExpand("invoice") ? invoice : invoice.id,
          ...(wantsExpand("line_items") ? { line_items: order.expanded.line_items } : {}),
        });
      }
      return Response.json({
        ...session,
        status,
        expires_at: expires,
        payment_status: "unpaid",
        customer: wantsExpand("customer") ? customer : customer.id,
        subscription: null,
        invoice: null,
        ...(wantsExpand("line_items") ? { line_items: order.expanded.line_items } : {}),
        url: status === "open" ? "https://checkout.stripe.com/c/pay/fixture" : null,
      });
    },
  );
  const stripe = new Stripe("sk_test_synthetic", { httpClient: http, maxNetworkRetries: 0 });
  return {
    stripe,
    calls,
    pay: () => {
      status = "complete";
    },
  };
}

async function start(interval: TeamQuoteV1["interval"], quantity: number, guest: boolean) {
  const price = proFixturePrice(interval);
  const priceKey = "EGGHEAD_PRO_" + interval.toUpperCase() + "_PRICE";
  const key = randomBytes(32).toString("hex");
  const env: Record<string, string> = {
    SUBSCRIPTION_BUILDER_HMAC_KEY: key,
    EGGHEAD_TEAM_CHECKOUT_ENABLED: "1",
    EGGHEAD_TEAM_WRITES_ENABLED: "1",
    EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
    EGGHEAD_MEMBERSHIP_SALES: "1",
    EGGHEAD_MEMBERSHIP_ADAPTER: "1",
    SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: "bpc_fixture",
    EGGHEAD_PRO_PRODUCT: price.product,
    [priceKey]: price.id,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", key);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", MEMBERSHIP_ORIGIN);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", key);
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_PRODUCT_ID", "egghead-pro");
  const quote = quoteTeam(
    { interval, quantity },
    { country: "US", mode: "live", pinnedPrice: price.id },
  );
  assert.ok(quote);
  localOnly();
  const db = getMembershipDatabase();
  const pool = getEggheadMysqlPool();
  const id = randomBytes(12).toString("hex");
  const email = id + "@example.invalid";
  const now = new Date();
  const userId = "owner-" + id;
  const identityHmac = await signupIdentityHmac(email);
  async function reserveBuyer() {
    if (guest) {
      const link = await issueSignupCheckoutLink(db, { identityHmac, emailNormalized: email, now });
      assert.equal(link.kind, "issued");
      return { kind: "guest" as const, linkToken: link.linkToken };
    }
    await pool.query(
      "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
      [userId, email],
    );
    const { organization } = await ensurePersonalOrganization({ id: userId, email });
    return { kind: "signed" as const, userId, organizationId: organization.id };
  }
  const buyer = await reserveBuyer();
  const reserved = await reservePaymentAttempt(db, {
    buyer,
    email,
    order: { kind: "team", quote },
    now,
  });
  assert.equal(reserved.kind, "create");
  const { attempt } = reserved;
  const actor =
    buyer.kind === "signed" ? { userId, organizationId: buyer.organizationId } : undefined;
  const order = paidTeam(quote, actor, guest ? attempt.intentId : attempt.pin.id, email, id);
  const customerId = order.customer.id;
  if (actor)
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'it-preview',?,1)",
      ["mc-" + id, userId, customerId],
    );
  const { stripe, calls, pay } = transport(order, paymentKeys(attempt));
  const paymentsAdapter = new MembershipStripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: key,
  });
  paymentsAdapter.stripe = stripe;
  fixture.provider.mockReturnValue({ options: { paymentsAdapter } });
  const mapping = { merchantAccountId: "it-preview", status: 1 };
  fixture.services.mockReturnValue({
    configuration: { live: true, productId: quote.product },
    payments: paymentsAdapter,
    db: { query: { merchantAccount: { findFirst: async () => mapping } } },
    adapter: {
      getMerchantCustomerForUserId: async () => ({ ...mapping, userId, identifier: customerId }),
      getMerchantProductForProductId: async () => ({
        ...mapping,
        id: "mp",
        productId: quote.product,
        identifier: price.product,
      }),
      getMerchantPriceForPriceId: async () => ({
        ...mapping,
        priceId: quote.localPrice,
        merchantProductId: "mp",
        identifier: price.id,
      }),
    },
  });
  fixture.product.mockResolvedValue({
    prices: [
      {
        id: quote.localPrice,
        productId: quote.product,
        status: 1,
        unitAmount: proSeatCents(interval, 1) / 100,
        fields: {
          offer: { offered: true },
          stripe: {
            identifier: price.id,
            productIdentifier: price.product,
            livemode: true,
            active: true,
            supported: false,
            type: "recurring",
            currency: "usd",
            unitAmountMinor: null,
            recurring: {
              interval: price.recurring.interval,
              intervalCount: price.recurring.interval_count,
            },
          },
        },
      },
    ],
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("https://builder.egghead.io" + MEMBER_PATH);
    return handleMembershipRequest(new Request(url, init), MEMBER_PATH, async () => stripe, {
      ...env,
      VERCEL_ENV: "production",
      VERCEL_PROJECT_ID: "prj_OtARiXifs2peRMefbLqjN0PxguRg",
      STRIPE_SECRET_TOKEN: "sk_live_synthetic",
    });
  });
  const opened = await builderTeamCheckout({
    attempt,
    buyer: actor ? { ...actor, customerId } : { email },
    requestOrigin: MEMBERSHIP_ORIGIN,
  });
  expect(opened.id).toBe(order.session.id);
  expect(
    await advancePaymentAttempt(
      db,
      attempt,
      { kind: "readback", session: opened.observation },
      now,
    ),
  ).toBe("pay_open");
  expect(calls.filter((call) => call === "POST /v1/checkout/sessions")).toHaveLength(1);
  function pause() {
    for (const flag of [
      "EGGHEAD_TEAM_CHECKOUT_ENABLED",
      "EGGHEAD_NATIVE_SIGNUP_ENABLED",
      "EGGHEAD_MEMBERSHIP_SALES",
      "EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED",
    ]) {
      env[flag] = "0";
      vi.stubEnv(flag, "0");
    }
    env[priceKey] = "price_rotated";
    vi.stubEnv(priceKey, "price_rotated");
  }
  return { attempt, order, actor, opened, db, stripe, paymentsAdapter, calls, pay, pause };
}

type Checkout = Awaited<ReturnType<typeof start>>;
async function deliver({ order, stripe, pay }: Checkout, unpaid: boolean) {
  pay();
  const { event, session } = order;
  const body = JSON.stringify({
    ...event,
    object: "event",
    livemode: true,
    data: { object: unpaid ? { ...session, payment_status: "unpaid" } : session },
  });
  const secret = randomBytes(32).toString("hex");
  vi.stubEnv("SUBSCRIPTION_STRIPE_WEBHOOK_SECRET", secret);
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret });
  fixture.subscription.mockImplementation(async (_provider: unknown, id: string) => {
    const raw = await stripe.subscriptions.retrieve(id);
    await assertEggheadSubscriptionTenant(raw, (resource, ref) => stripe[resource].retrieve(ref));
    return raw;
  });
  // Only the webhook's mode check sees a production-shaped event. Pool
  // selection and all SQL must continue to see the local runtime.
  const mode = vi.spyOn(runtime, "getEggheadRuntime").mockReturnValueOnce("production");
  try {
    const response = await handleMembershipWebhook(
      new Request("http://localhost/api/stripe/subscriptions", {
        method: "POST",
        body,
        headers: { "stripe-signature": signature },
      }),
    );
    expect(response.status).toBe(200);
  } finally {
    mode.mockRestore();
  }
  expect(fixture.send).toHaveBeenCalledTimes(1);
  const message = JSON.stringify(fixture.send.mock.calls[0]?.[0]);
  expect(message.includes(order.customer.email)).toBe(false);
  return z.object({ data: z.object({ stripeEvent: z.unknown() }) }).parse(JSON.parse(message)).data
    .stripeEvent;
}

async function fulfill(checkout: Checkout, state: "paid" | "parked" | "unpaid" | "failed") {
  const { order, db, paymentsAdapter, actor, opened, attempt } = checkout;
  if (state === "parked") {
    expect(
      await advancePaymentAttempt(
        db,
        attempt,
        {
          kind: "readback",
          session: { ...opened.observation, status: "complete", paymentStatus: "paid" },
        },
        new Date(),
      ),
    ).toBe("paid_pending");
    expect(
      await advancePaymentAttempt(
        db,
        attempt,
        { kind: "parked", sessionId: opened.id },
        new Date(),
      ),
    ).toBe("pay_parked");
  }
  const event = await deliver(checkout, state === "unpaid");
  const store = createSubscriptionStore(db, Date.now, async () => true);
  const owners: string[] = [];
  const welcomes: { userId: string; text: string; recipientMatches: boolean }[] = [];
  const steps = {
    run: async (_name: string, work: () => Promise<unknown>) => work(),
    sendAnnouncement: async ({ userId }: { userId: string }) => {
      owners.push(userId);
    },
  };
  const run = () =>
    handleCheckoutSessionCompleted(event, steps.run, {
      writesAllowed: () => true,
      routeEvent: async () => ({
        stamp: {
          eventId: order.event.id,
          owner: "cb",
          basis: "customer_timeline",
          markerGeneration: 1,
          decidedAt: 1,
        },
        eventCreated: order.event.created,
        stripeCustomerId: order.customer.id,
      }),
      loadSnapshot: async (id) =>
        normalizeStripeBillingSnapshot(await paymentsAdapter.getSubscription(id), {
          ...order.snapshot.event,
          observedAt: Date.now(),
        }),
      createRows: async (session, snapshot) => {
        const expanded = await paymentsAdapter.getCheckoutSession(session.id);
        assert.ok(typeof expanded.invoice === "string");
        const invoice = await paymentsAdapter.getInvoice(expanded.invoice);
        return fulfillTeamCheckout(
          session,
          snapshot,
          { ...expanded, invoice: state === "failed" ? { ...invoice, status: "void" } : invoice },
          {
            db,
            live: true,
            env: process.env,
            now: () => new Date(),
            newUserId: () => randomUUID(),
            identityHmac: signupIdentityHmac,
            isSuppressed: async () => false,
            existingUserHasMembership: async () => false,
            billingOverlap: async () => false,
            routeReaders: {
              cbUserExists: async () => Boolean(actor),
              isSuppressed: async () => false,
              railsIdHeldByOtherCbUser: async () => false,
              legacyIndex: {
                lookup: async () => [],
                newestCompletedRun: async () => ({
                  seq: 1,
                  completedAt: Date.now(),
                  keyFingerprint: "k",
                }),
                keyFingerprint: async () => "k",
              },
            },
          },
        );
      },
      reconcile: (billing, ownership) => store.reconcile(billing, ownership),
      announce: checkoutAnnouncer(steps, randomUUID(), (rows, step) =>
        welcomeAnnouncedSignup(rows, step, async (userId) => {
          expect(rows.team).toBe(true);
          expect(
            await teamCheckoutReady(
              userId,
              checkoutSubscriptionId(order.subscription.id),
              order.subscription.id,
            ),
          ).toBe(true);
          const pool = getEggheadMysqlPool();
          return sendNativeSignupWelcome(
            userId,
            {
              authEnabled: () => true,
              userEmail: (id) => userEmailById(pool, id),
              issueSignInLink: (input) => issueSignInLink(pool, input),
              origin: () => MEMBERSHIP_ORIGIN,
              from: () => "fixture@example.invalid",
              now: () => new Date(),
              send: async (mail) => {
                welcomes.push({
                  userId,
                  text: mail.text,
                  recipientMatches: mail.to === order.customer.email,
                });
              },
            },
            rows.team,
          );
        }),
      ),
    });
  const result = await run();
  if (state !== "paid") {
    expect(result).toMatchObject({
      status: "skipped",
      reason: state === "unpaid" ? "unpaid-or-other-mode" : "checkout-buyer-unverified",
    });
    expect(owners).toEqual([]);
    expect(welcomes).toEqual([]);
    return;
  }
  expect(result.status).toBe("active");
  await run();
  expect(owners).toHaveLength(1);
  const [owner] = owners;
  assert.ok(owner);
  if (actor) expect(owner).toBe(actor.userId);
  expect(welcomes.map((mail) => mail.userId)).toEqual(actor ? [] : [owner]);
  const [mail] = welcomes;
  if (mail) {
    expect(mail.recipientMatches).toBe(true);
    const link = new URL(/https:\S+/.exec(mail.text)?.[0] ?? "");
    expect(link.origin).toBe(MEMBERSHIP_ORIGIN);
    expect(link.pathname).toBe("/signin/link");
    expect(link.searchParams.get("next")).toBe("/team");
    const secret = link.searchParams.get("t");
    assert.ok(secret);
    const consume = () => ConsumedSignupLink.consume(secret, new Date());
    const first = await consume();
    expect(first?.userId).toBe(owner);
    expect(await consume()).toBeNull();
  }
  const roster = await getOwnedTeamSubscription(owner);
  expect(roster).toMatchObject({
    ownerId: owner,
    ownerHasSeat: true,
    usedSeats: 1,
    availableSeats: order.quote.quantity - 1,
    totalSeats: order.quote.quantity,
  });
  expect(roster?.members[0]?.email === order.customer.email).toBe(true);
  assert.ok(roster);
  expect(await teamCheckoutReady(owner, roster.id, order.subscription.id)).toBe(true);
  expect((await getBillingSubscriptionForUser(owner))?.id).toBe(roster.id);
  expect((await getMembershipBillingSummary(owner))?.invoicePdfUrl).toBe(
    "https://invoice.example.invalid/" + order.invoice.id,
  );
  const invoiceReads = () =>
    checkout.calls.filter((call) => call.startsWith("GET /v1/invoices/")).length;
  const before = invoiceReads();
  const unrelated = randomUUID();
  expect(await getMembershipBillingSummary(unrelated)).toBeNull();
  expect(invoiceReads()).toBe(before);
  expect(await getBillingSubscriptionForUser(unrelated)).toBeNull();
  expect(await getOwnedTeamSubscription(unrelated)).toBeNull();
  expect(await hasCheckoutSeat(unrelated, roster.id, order.subscription.id)).toBe(false);
  expect(await teamCheckoutReady(unrelated, roster.id, order.subscription.id)).toBe(false);
}

for (const interval of ["monthly", "quarterly", "annual"] as const) {
  for (const quantity of [2, 5, 100]) {
    for (const guest of [true, false]) {
      const label = (guest ? "guest" : "signed") + " " + interval + " " + quantity;
      it(label + " delivers the verified order once after sales pause", async () => {
        const checkout = await start(interval, quantity, guest);
        checkout.pause();
        await fulfill(checkout, "paid");
      });
      it(label + " expires the original order after pause and price rotation", async () => {
        const { attempt, order, db, actor, opened, calls, pause } = await start(
          interval,
          quantity,
          guest,
        );
        pause();
        const status = await expireBuilderTeamCheckout({
          quote: order.quote,
          quantity,
          orderKey: attempt.pin.orderKey,
          customerId: order.customer.id,
          sessionId: opened.id,
          ...(actor
            ? { action: "expire-team-checkout", ...actor, attempt: attempt.pin.id }
            : { action: "expire-team-signup-checkout", signupIntentId: attempt.intentId }),
        });
        expect(status).toBe("expired");
        expect(
          await advancePaymentAttempt(
            db,
            attempt,
            { kind: "readback", session: { ...opened.observation, status } },
            new Date(),
          ),
        ).toBe("pay_expired");
        expect(calls.filter((call) => call.endsWith("/expire"))).toHaveLength(1);
        expect(fixture.send).not.toHaveBeenCalled();
      });
    }
  }
}
for (const state of ["unpaid", "parked", "failed"] as const) {
  it("sends no guest welcome for " + state + " checkout", async () => {
    await fulfill(await start("annual", 5, true), state);
  });
}

it("requires line_items expansion: MembershipStripePaymentAdapter passes verifyTeamPurchase while omitting line_items fails with checkout-buyer-unverified", async () => {
  const checkout = await start("annual", 2, true);
  checkout.pay();
  const { order, paymentsAdapter, stripe } = checkout;

  const expanded = await paymentsAdapter.getCheckoutSession(order.session.id);
  assert.ok(typeof expanded.invoice === "string");
  const invoice = await paymentsAdapter.getInvoice(expanded.invoice);
  expect(verifyTeamPurchase(order.signed, order.snapshot, { ...expanded, invoice })).toMatchObject({
    email: order.customer.email,
    currentQuantity: 2,
  });

  const withoutLineItems = await stripe.checkout.sessions.retrieve(order.session.id, {
    expand: ["customer", "subscription"],
  });
  expect("line_items" in withoutLineItems).toBe(false);
  try {
    verifyTeamPurchase(order.signed, order.snapshot, { ...withoutLineItems, invoice });
    throw new Error("Expected verifyTeamPurchase to reject session without line_items");
  } catch (error) {
    expect(error).toBeInstanceOf(SubscriptionDataError);
    expect(error instanceof SubscriptionDataError ? error.code : null).toBe(
      "checkout-buyer-unverified",
    );
  }
});
