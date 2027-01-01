const discountRows = vi.hoisted((): { current: readonly unknown[] } => ({ current: [] }));
vi.mock("../src/subscriptions/discount-catalog", () => ({
  loadDiscounts: async () => discountRows.current,
}));
// Run with pnpm subscription:team-proof:mysql-test on an empty loopback *_test
// schema. Builder accepts only live-shaped orders. Fake that environment and
// intercept both HTTP transports, keeping the real SQL writer on local MySQL.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import Stripe from "stripe";
import {
  getMembershipStripeProvider,
  MembershipStripePaymentAdapter,
  retrieveTeamCheckoutSession,
} from "../src/coursebuilder/stripe-provider";
import {
  getMembershipBillingPortalUrl,
  getMembershipBillingSummary,
} from "../src/subscriptions/billing";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { checkoutSubscriptionId } from "../src/subscriptions/checkout-row";
import * as runtime from "../src/runtime";
import {
  hostedMembershipCheckout,
  hostedSignupCheckout,
  MEMBERSHIP_ORIGIN,
  membershipCustomerMetadata,
  PORTAL_LABEL,
  PRO_PRODUCT,
  proSeatCents,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import { MEMBER_PATH } from "@egghead/core/membership-request";
import type { ProInterval } from "@egghead/core/membership-offer";
import { quoteTeam, type TeamQuoteV1 } from "@egghead/core/team-offer";
import { handleMembershipRequest } from "../../builder-egghead/src/server/membership/requests";
import { completedSubscriptionCheckout } from "../../../scripts/subscription-checkout-fixture";
import { paidTeam } from "../../../scripts/team-checkout-fixture";
import { closeAfterRefund } from "../../../scripts/refunded-order-fixture";
import { proFixtureProduct, proFixturePrice } from "../../../scripts/subscription-pro-fixture";
import { assertLocalDockerDatabaseUrl, getEggheadMysqlPool } from "../src/db/local-docker";
import { profile as portalProfile } from "../../builder-egghead/test/content/membership-fixtures";
import { mapInOrder } from "../src/subscriptions/grants/in-order";
import { closeEggheadDatabase } from "../src/db/adapter";
import { runtimeSignupStartDeps, signupIdentityHmac } from "../src/signup/native-signup-runtime";
import { linkCodeIn } from "../src/signup/link-code";
import { planSignupStartEmail } from "../src/signup/native-signup-start";
import {
  claimSignupCheckoutLink,
  issueSignupCheckoutLink,
  quotedLinkLostOffer,
  recordSignupCheckoutSession,
  takeLinkForReissue,
  reviewSignupQuote,
} from "../src/signup/native-signup-intent-store";
import { pinSignupQuote, startSignupQuote } from "../src/signup/signup-discount";
import { displayDiscount } from "../src/subscriptions/discount-pricing";
import { resolveDiscount } from "@egghead/discounts/catalog";
import { sendSignupStartNow } from "../src/signup/native-signup-defer";
import { NATIVE_SIGNUP_FLAG_ENV } from "../src/signup/signup-route";
import {
  continueSignupCheckout,
  REPEAT_LOOK_MS,
  type SignupCheckoutDeps,
} from "../src/signup/native-signup-checkout";
import {
  openSignupCheckout,
  runtimeSignupCheckoutDeps,
} from "../src/signup/native-signup-checkout-runtime";
import { closeTeamAttempt } from "../src/subscriptions/team-checkout";
import { fulfillNativeSignupCheckout } from "../src/signup/native-signup-fulfillment";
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
  runCheckoutCreation,
  alertOnCheckoutRetriesExhausted,
} from "../src/inngest/stripe-subscription";
import {
  builderTeamCheckout,
  expireBuilderTeamCheckout,
} from "../src/subscriptions/builder-payments";
import { mySqlDrizzleAdapter } from "@coursebuilder/adapter-drizzle/mysql";
import { mysqlTable } from "../src/db/mysql-table";
import { getMembershipServices } from "../src/subscriptions/catalog";
import {
  createMembershipCheckout,
  membershipCheckoutCustomer,
} from "../src/subscriptions/checkout";
import { getMembershipDatabase } from "../src/subscriptions/database";
import { CHECKOUT_SESSION_SECONDS } from "@egghead/core/checkout-session";
import { handleMembershipWebhook } from "../src/subscriptions/membership-webhook";
import { ensurePersonalOrganization } from "../src/subscriptions/personal-organization";
import { createSubscriptionStore } from "../src/subscriptions/store";
import { normalizeStripeBillingSnapshot } from "../src/subscriptions/stripe-billing";
import { getOwnedTeamSubscription } from "../src/subscriptions/team";
import { paymentKeys, paymentMirror } from "../src/subscriptions/team-attempt";
import { checkoutSupportReference } from "../src/subscriptions/alerts";
import {
  GUEST_TEAM_ATTEMPT_LEFT,
  GUEST_TEAM_ATTEMPT_SETTLED,
  GUEST_TEAM_EXPIRED_PAID,
  settleGuestTeamAttempt,
  TEAM_ATTEMPT_LEFT,
  TEAM_ATTEMPT_SETTLED,
} from "../src/subscriptions/team-mirror-settle";
import {
  INDIVIDUAL_RESERVATION_CLEARED,
  INDIVIDUAL_RESERVATION_KEPT,
  settleIndividualReservation,
} from "../src/subscriptions/individual-settle";
import {
  advancePaymentAttempt,
  holdPaidTeamOrder,
  personalOrgId,
  pinTeamExpiry,
  releaseUnpinnedAttempt,
  reservePaymentAttempt,
} from "../src/subscriptions/team-attempt-store";
import {
  openTeamCheckout,
  TEAM_ATTEMPT_KEPT,
  TEAM_ATTEMPT_RELEASED,
} from "../src/subscriptions/team-checkout";
import { fulfillTeamCheckout } from "../src/subscriptions/team-checkout-store";
import { recordHeldTeamOrder } from "../src/subscriptions/team-hold";
import { hasCheckoutReceipt } from "../src/subscriptions/checkout-receipts";
import { teamCheckoutReady } from "../src/subscriptions/team-checkout-readback";
import { verifyTeamPurchase } from "../src/subscriptions/team-fulfillment";
import { teamPricing, teamSignIn } from "../src/subscriptions/team-pricing";
import { FixedMessageError, SubscriptionDataError } from "../src/subscriptions/alerts";
import { EndedPlanUnreadError, MissingCustomerError } from "../src/subscriptions/pilot";
import { NonRetriableError } from "inngest";
import { assertEggheadSubscriptionTenant } from "../src/subscriptions/tenant";

const fixture = vi.hoisted(() => ({
  services: vi.fn(),
  provider: vi.fn(),
  product: vi.fn(),
  send: vi.fn(),
  subscription: vi.fn(),
  route: vi.fn(),
  paidRoute: vi.fn(),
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
// The legacy index is empty here, so a real route would send every buyer to Rails.
vi.mock("../src/signup/signup-route", async (original) => {
  const real = await original<typeof import("../src/signup/signup-route")>();
  fixture.paidRoute.mockImplementation(real.resolvePaidSignupRoute);
  return {
    ...real,
    resolveMembershipIdentity: fixture.route,
    resolvePaidSignupRoute: fixture.paidRoute,
  };
});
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

/** The one plan on sale, and the services web sells and delivers it with. */
function sellOnly(
  paymentsAdapter: MembershipStripePaymentAdapter,
  price: ReturnType<typeof proFixturePrice>,
  interval: ProInterval,
) {
  const catalogue = proCatalogue(interval, price);
  // Saved customers go through the real membership writer and CourseBuilder's
  // adapter on it, as in production: the writer refuses any statement outside
  // its allowlist. Only the catalogue rows, which this database lacks, are stubbed.
  const writer = getMembershipDatabase();
  const real = mySqlDrizzleAdapter(writer, mysqlTable);
  fixture.services.mockReturnValue({
    configuration: { live: true, productId: PRO_PRODUCT },
    payments: paymentsAdapter,
    db: {
      query: {
        merchantAccount: catalogue.account,
        merchantCustomer: writer.query.merchantCustomer,
      },
    },
    adapter: {
      getMerchantCustomerForUserId: real.getMerchantCustomerForUserId.bind(real),
      createMerchantCustomer: real.createMerchantCustomer.bind(real),
      ...catalogue.reads,
    },
  });
  fixture.product.mockResolvedValue(catalogue.product);
  return catalogue;
}

/** Sign-up routing's answer: a refusal names its reason. */
const routed = (kind: "rails" | "cb_new" | "existing_cb_account") =>
  kind === "rails" ? { kind, reason: "live_rails_subscription" } : { kind };

type Order = ReturnType<typeof paidTeam>;
type Individual = {
  id: string;
  token: string;
  userId: string;
  organizationId: string;
  customerId: string;
  status: "open" | "expired" | "complete";
  plan?: string;
  invoice?: string;
  listed?: boolean;
  listMore?: boolean;
  listFails?: boolean;
  payBeforeClose?: boolean;
  /** Stripe closes the session but leaves its declined plan payable. */
  staysPayable?: boolean;
  onRead?: () => Promise<unknown>;
  /** An individual create Stripe is still making: its reply waits for this. */
  onCreate?: () => Promise<unknown>;
  /** The `expires_at` each individual create sent, in order. */
  expiries?: number[];
  closes: number;
};
/** The session checkout.ts makes for a signed-in individual order, as Stripe returns it. */
function oldSession(old: Individual, plan: { id: string } | null) {
  return {
    id: old.id,
    object: "checkout.session",
    livemode: true,
    mode: "subscription",
    status: old.status,
    payment_status: old.status === "complete" ? "paid" : "unpaid",
    payment_intent: null,
    customer: old.customerId,
    client_reference_id: old.userId,
    subscription: plan ? plan.id : null,
    url: old.status === "open" ? "https://checkout.stripe.com/c/pay/individual" : null,
    metadata: {
      site: "egghead.io",
      egghead_owner: "cb",
      egghead_checkout: "membership-v1",
      egghead_checkout_id: old.token,
      productId: PRO_PRODUCT,
      priceId: PRO_PRODUCT + "-annual",
      userId: old.userId,
      organizationId: old.organizationId,
      bulk: "false",
    },
  };
}
function transport(order: Order, keys: ReturnType<typeof paymentKeys>) {
  const { session, customer, line, subscription, invoice } = order;
  const price = line.price;
  const product = { ...proFixtureProduct, livemode: true };
  const calls: string[] = [];
  // Every session create's idempotency key, in order.
  const createKeys: string[] = [];
  // Every individual session create: its attempt and the expiry it asked for (0: none).
  const individualCreates: Array<{ attempt: string; expiresAt: number }> = [];
  const sessionExpands: Array<{ method: string; path: string; expands: string[] }> = [];
  let status: "open" | "expired" | "complete" = "open";
  let expires = 0;
  // What a tried card leaves behind: the session names its subscription.
  let tried: { subscription: string; invoices: string[] } | null = null;
  const elsewhere: Array<Record<string, unknown>> = [];
  // An old individual checkout on the same customer, for the settle step.
  let individual: Individual | null = null;
  // The customer as Stripe now holds it: a create stamps its own metadata.
  let made: Omit<typeof customer, "metadata"> & { metadata: Record<string, string> } = customer;
  let customerDeleted = false;
  const triedPlan = () => ({ ...subscription, status: tried?.subscription });
  // Reads of the declined plan that still show it incomplete after a close.
  let endLag = 0;
  let endPending = false;
  let lookupsFail = false;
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
      if (request.method === "POST" && path === "/v1/checkout/sessions")
        createKeys.push(request.headers.get("idempotency-key") ?? "");
      const individualAttempt = form.get("metadata[egghead_checkout_id]");
      // A signed-in individual order: one seat, on an organization (a team is bulk,
      // a guest signup has no organization).
      if (
        request.method === "POST" &&
        path === "/v1/checkout/sessions" &&
        individualAttempt &&
        form.get("metadata[bulk]") === "false" &&
        form.has("metadata[organizationId]")
      )
        individualCreates.push({
          attempt: individualAttempt,
          expiresAt: Number(form.get("expires_at") ?? 0),
        });
      if (path.startsWith("/v1/checkout/sessions")) {
        sessionExpands.push({ method: request.method, path, expands });
      }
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
      if (path === "/v1/customers/search" || (path === "/v1/customers" && request.method === "GET"))
        return Response.json({ data: [made], has_more: false });
      if (path === "/v1/customers") {
        // Each guest attempt has its own key. Only the first attempt's is known.
        // A signed-in buyer's customer is keyed by user, as the builder makes it.
        const owner = "userId" in session.metadata ? session.metadata.userId : null;
        const expected = owner
          ? "egghead-pro-customer-" + createHash("sha256").update(owner).digest("hex")
          : keys.customer;
        if (owner || status === "open")
          expect(request.headers.get("idempotency-key")).toBe(expected);
        expect(form.get("email") === customer.email).toBe(true);
        const metadata = Object.fromEntries(
          [...form.entries()].flatMap(([name, value]) => {
            const field = /^metadata\[(.+)\]$/.exec(name)?.[1];
            return field ? [[field, value]] : [];
          }),
        );
        made = { ...customer, metadata };
        return Response.json(made);
      }
      // Stripe always reports a balance; a guest signup refuses a customer without one.
      if (path === "/v1/customers/" + customer.id)
        return Response.json(
          customerDeleted
            ? { id: customer.id, object: "customer", deleted: true }
            : { balance: 0, ...made },
        );
      const old = individual;
      if (old) {
        const late = old.onCreate;
        if (late && path === "/v1/checkout/sessions" && request.method === "POST") {
          delete old.onCreate;
          old.token = form.get("metadata[egghead_checkout_id]") ?? "";
          old.status = "open";
          // Stripe closes the session when the create asked; 24 hours if it didn't.
          const asked = Number(form.get("expires_at") ?? 0);
          old.expiries = [...(old.expiries ?? []), asked];
          await late();
          return Response.json({
            ...oldSession(old, null),
            amount_total: proSeatCents("annual", 1),
            currency: "usd",
            expires_at: asked || Math.floor(Date.now() / 1000) + 86_400,
          });
        }
        const oldLookup = "/v1/checkout/sessions/" + old.id;
        const oldPlan = old.plan
          ? {
              ...subscription,
              id: old.id + "Plan",
              status: old.plan,
              latest_invoice: old.id + "Inv",
            }
          : null;
        if (path === "/v1/checkout/sessions" && request.method === "GET") {
          expect(url.searchParams.get("customer")).toBe(customer.id);
          if (old.listFails)
            return Response.json(
              { error: { type: "invalid_request_error", message: "restricted" } },
              { status: 403 },
            );
          return Response.json({
            object: "list",
            data: old.listed ? [oldSession(old, oldPlan)] : [],
            has_more: Boolean(old.listMore),
          });
        }
        if (path === oldLookup && request.method === "GET") {
          // The builder's own read, just before it closes the session.
          if (wantsExpand("line_items") && old.payBeforeClose) {
            old.status = "complete";
            old.plan = "active";
          }
          await old.onRead?.();
          return Response.json({
            ...oldSession(old, oldPlan),
            ...(wantsExpand("line_items")
              ? { line_items: { object: "list", has_more: false, data: [{ quantity: 1, price }] } }
              : {}),
          });
        }
        if (path === oldLookup + "/expire") {
          // Builder sends no key of its own: Stripe would replay a stored failure.
          expect(request.headers.get("idempotency-key") ?? "").not.toMatch(/^egghead-/);
          // Stripe replays a repeated close under the same key.
          if (old.status !== "expired") {
            expect(old.status).toBe("open");
            old.status = "expired";
            old.closes += 1;
            // Stripe ends a declined plan and voids its invoice inside the close.
            if (old.plan === "incomplete" && old.invoice === "open" && !old.staysPayable) {
              old.plan = "incomplete_expired";
              old.invoice = "void";
            }
          }
          return Response.json(oldSession(old, oldPlan));
        }
        if (oldPlan && path === "/v1/subscriptions/" + oldPlan.id) return Response.json(oldPlan);
        if (oldPlan && path === "/v1/invoices/" + old.id + "Inv")
          return Response.json({ ...invoice, id: old.id + "Inv", status: old.invoice ?? "paid" });
        // Builder's settle read: every invoice of the old plan.
        if (
          oldPlan &&
          path === "/v1/invoices" &&
          url.searchParams.get("subscription") === oldPlan.id
        )
          return Response.json({
            object: "list",
            data: [
              {
                ...invoice,
                id: old.id + "Inv",
                subscription: oldPlan.id,
                status: old.invoice ?? "paid",
              },
            ],
            has_more: false,
          });
      }
      if (path === "/v1/subscriptions")
        return Response.json({
          data: [
            ...(tried ? [triedPlan()] : []),
            ...(status === "complete" ? [subscription] : []),
            ...elsewhere,
            ...(old?.plan ? [{ ...subscription, id: old.id + "Plan", status: old.plan }] : []),
          ],
          has_more: false,
        });
      if (path === "/v1/subscriptions/" + subscription.id && tried) {
        // Stripe ends a closed session's declined plan a moment after the close.
        if (endPending && endLag > 0) endLag -= 1;
        else if (endPending) {
          endPending = false;
          tried = { subscription: "incomplete_expired", invoices: ["void"] };
        }
        return Response.json(triedPlan());
      }
      if (path === "/v1/invoices" && tried) {
        expect(url.searchParams.get("subscription")).toBe(subscription.id);
        return Response.json({
          data: tried.invoices.map((state) => ({ ...invoice, status: state })),
          has_more: false,
        });
      }
      if (path === "/v1/subscriptions/" + subscription.id)
        return Response.json({ ...subscription, latest_invoice: invoice.id });
      if (path === "/v1/invoices/" + invoice.id)
        return Response.json({
          ...invoice,
          invoice_pdf: "https://invoice.example.invalid/" + invoice.id,
        });
      const lookup = "/v1/checkout/sessions/" + session.id;
      if (lookupsFail && path === lookup && request.method === "GET")
        return Response.json({ error: { type: "api_error", message: "down" } }, { status: 500 });
      // A new attempt after the first has settled. It got through every check, so
      // stop here: only the first order is modelled.
      if (path === "/v1/checkout/sessions" && status !== "open") {
        expect(form.get("customer")).toBe(customer.id);
        return Response.json({ error: { type: "api_error", message: "stop" } }, { status: 500 });
      }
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
        // Builder sends no key of its own: Stripe would replay a stored failure.
        expect(request.headers.get("idempotency-key") ?? "").not.toMatch(/^egghead-/);
        status = "expired";
        if (tried && endLag > 0) endPending = true;
        else if (tried) tried = { subscription: "incomplete_expired", invoices: ["void"] };
      } else if (path !== lookup) throw new Error("Unexpected Stripe request");
      if (status === "complete") {
        // Stripe keeps the expiry on a paid session, and drops its page.
        return Response.json({
          ...session,
          expires_at: expires,
          url: null,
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
        subscription: tried ? subscription.id : null,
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
    createKeys,
    individualCreates,
    sessionExpands,
    pay: () => {
      status = "complete";
    },
    /** After a close, the declined plan still reads incomplete this many times. */
    endLater: (reads: number) => {
      endLag = reads;
      if (reads === 0 && endPending) {
        endPending = false;
        tried = { subscription: "incomplete_expired", invoices: ["void"] };
      }
    },
    decline: (left = { subscription: "incomplete", invoices: ["open"] }) => {
      tried = left;
    },
    /** Every read of the team session fails from now on. */
    breakSessionReads: () => {
      lookupsFail = true;
    },
    /** The team session's Stripe customer is deleted. */
    deleteCustomer: () => {
      customerDeleted = true;
    },
    /** Another egghead plan at the same address, from some other checkout. */
    subscribeElsewhere: (state: string, stamp: { userId?: string } = {}) => {
      elsewhere.push({
        ...subscription,
        metadata: { ...subscription.metadata, ...stamp },
        id: subscription.id + "Other",
        status: state,
        ended_at: state === "canceled" ? 1_700_000_000 : null,
      });
    },
    /** An old individual checkout, as the settle step will find it in Stripe. */
    holdIndividual: (model: Individual) => {
      individual = model;
    },
    individual: () => individual,
    /** Stripe expires that unfinished plan. A canceled plan still counts as other billing. */
    endElsewhere: () => {
      for (const plan of elsewhere) plan["status"] = "incomplete_expired";
    },
    /** The session times out. Stripe normally ends the subscription with it. */
    lapse: (left = { subscription: "incomplete_expired", invoices: ["void"] }) => {
      status = "expired";
      if (tried) tried = left;
    },
  };
}

/** The catalogue rows for one Pro price, which this database lacks. */
function proCatalogue(
  interval: TeamQuoteV1["interval"],
  price: ReturnType<typeof proFixturePrice>,
) {
  const mapping = { merchantAccountId: "it-preview", status: 1 };
  const localPrice = `${PRO_PRODUCT}-${interval}`;
  const reads = {
    getMerchantProductForProductId: async () => ({
      ...mapping,
      id: "mp",
      productId: PRO_PRODUCT,
      identifier: price.product,
    }),
    getMerchantPriceForPriceId: async () => ({
      ...mapping,
      priceId: localPrice,
      merchantProductId: "mp",
      identifier: price.id,
    }),
  };
  const product = {
    prices: [
      {
        id: localPrice,
        productId: PRO_PRODUCT,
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
  };
  return { account: { findFirst: async () => mapping }, reads, product };
}

/** A signed-in buyer either already has a saved Stripe customer or gets one now. */
type Customer = "saved" | "new";
async function start(
  interval: TeamQuoteV1["interval"],
  quantity: number,
  guest: boolean,
  customer: Customer = "saved",
) {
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
  if (actor && customer === "saved")
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'it-preview',?,1)",
      ["mc-" + id, userId, customerId],
    );
  const {
    stripe,
    calls,
    createKeys,
    individualCreates,
    sessionExpands,
    pay,
    decline,
    breakSessionReads,
    deleteCustomer,
    endLater,
    lapse,
    subscribeElsewhere,
    endElsewhere,
    holdIndividual,
    individual,
  } = transport(order, paymentKeys(attempt));
  const paymentsAdapter = new MembershipStripePaymentAdapter({
    stripeToken: "sk_test_synthetic",
    stripeWebhookSecret: key,
  });
  paymentsAdapter.stripe = stripe;
  fixture.provider.mockReturnValue({ options: { paymentsAdapter } });
  const catalogue = sellOnly(paymentsAdapter, price, interval);
  let afterBuilder: (() => Promise<unknown>) | null = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("https://builder.egghead.io" + MEMBER_PATH);
    const reply = await askBuilder(url, init);
    const next = afterBuilder;
    afterBuilder = null;
    await next?.();
    return reply;
  });
  const askBuilder = (url: string, init: RequestInit) =>
    handleMembershipRequest(new Request(url, init), MEMBER_PATH, async () => stripe, {
      ...env,
      VERCEL_ENV: "production",
      VERCEL_PROJECT_ID: "prj_OtARiXifs2peRMefbLqjN0PxguRg",
      STRIPE_SECRET_TOKEN: "sk_live_synthetic",
    });
  if (actor && customer === "new") {
    const services = getMembershipServices();
    assert.ok(services);
    expect(await membershipCheckoutCustomer(services, { id: userId, email }, "it-preview")).toBe(
      customerId,
    );
    const [saved] = z
      .array(z.object({ identifier: z.string(), status: z.number() }))
      .parse(
        (
          await pool.query(
            "SELECT identifier, status FROM egghead_MerchantCustomer WHERE userId = ? AND merchantAccountId = 'it-preview'",
            [userId],
          )
        )[0],
      );
    expect(saved).toEqual({ identifier: customerId, status: 1 });
  }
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
  // A guest who signs up partway is a signed-in buyer from then on.
  let signedIn = Boolean(actor);
  async function signUp() {
    assert.ok(!signedIn);
    await pool.query(
      "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
      [userId, email],
    );
    await ensurePersonalOrganization({ id: userId, email });
    signedIn = true;
  }
  function quoteFor(seats: number, pinnedPrice = price.id) {
    const selected = quoteTeam(
      { interval, quantity: seats },
      { country: "US", mode: "live", pinnedPrice },
    );
    assert.ok(selected);
    return selected;
  }
  /** The buyer submits the reviewed team form, for these seats. */
  async function click(
    seats = quantity,
    options: {
      route?: "rails" | "cb_new" | "existing_cb_account";
      pinned?: string;
      native?: boolean;
    } = {},
  ) {
    const selected = quoteFor(seats, options.pinned);
    if (signedIn) {
      if (!options.native)
        await pool.query(
          "UPDATE egghead_User SET fields=JSON_SET(fields,'$.legacyRailsUserId',?) WHERE id=?",
          ["rails-" + id, userId],
        );
      fixture.route.mockResolvedValue(routed(options.route ?? "existing_cb_account"));
      return openTeamCheckout({
        buyer: { user: { id: userId, email } },
        quote: selected,
        requestOrigin: MEMBERSHIP_ORIGIN,
      });
    }
    fixture.route.mockResolvedValue(routed(options.route ?? "cb_new"));
    const link = await issueSignupCheckoutLink(db, {
      identityHmac,
      emailNormalized: email,
      now: new Date(),
    });
    assert.equal(link.kind, "issued");
    return openTeamCheckout({
      buyer: { linkToken: link.linkToken },
      quote: selected,
      requestOrigin: MEMBERSHIP_ORIGIN,
    });
  }
  /** Reserve these seats directly, as a request that has not reached the builder yet. */
  async function reserve(seats: number) {
    const next = await reservePaymentAttempt(db, {
      buyer: signedIn
        ? { kind: "signed", userId, organizationId: personalOrgId(userId) }
        : {
            kind: "guest",
            linkToken: await (async () => {
              const link = await issueSignupCheckoutLink(db, {
                identityHmac,
                emailNormalized: email,
                now: new Date(),
              });
              assert.equal(link.kind, "issued");
              return link.linkToken;
            })(),
          },
      email,
      order: { kind: "team", quote: quoteFor(seats) },
      now: new Date(),
    });
    assert.equal(next.kind, "create");
    return next.attempt;
  }
  /** The builder's own catalogue read fails, after web's checks and before the pin. */
  function breakBuilderCatalogue() {
    fixture.product.mockResolvedValueOnce(catalogue.product).mockResolvedValueOnce(undefined);
  }
  /** A day passes for the buyer's current attempt, well past the 23-hour replay window. */
  async function ageAttempt() {
    await pool.query(
      "UPDATE egghead_NativeSignupIntent SET attemptStartedAt = attemptStartedAt - INTERVAL 24 HOUR WHERE identityHmac = ?",
      [identityHmac],
    );
  }
  /**
   * An individual checkout this buyer started before, as checkout.ts leaves it:
   * the reservation on the personal organization, and the session in Stripe.
   * `recorded` has the session id saved, `lost` lost the create's reply, and
   * `none` never reached Stripe. `age` is seconds since it was reserved.
   */
  async function leaveIndividual(
    model: {
      session?: "recorded" | "lost" | "none";
      age?: number;
      legacy?: boolean;
    } & Partial<Omit<Individual, "id" | "token" | "userId" | "organizationId" | "customerId">> = {},
  ) {
    const { session = "recorded", age = 3600, legacy = false, ...stripeSide } = model;
    const token = randomUUID();
    const sessionId = "cs_live_indiv" + id;
    const at = Math.floor(Date.now() / 1000) - age;
    const reservation = {
      country: "US",
      pendingUntil: at + 120,
      productId: PRO_PRODUCT,
      priceId: PRO_PRODUCT + "-annual",
      quantity: 1,
      token,
      ...(legacy ? {} : { version: 2 }),
      ...(session === "recorded" ? { sessionId, sessionExpiresAt: at + 1800 } : {}),
    };
    await pool.query(
      "UPDATE egghead_Organization SET fields = JSON_SET(COALESCE(fields, JSON_OBJECT()), '$.stripeSubscriptionCheckout', CAST(? AS JSON)) WHERE id = ?",
      [JSON.stringify(reservation), personalOrgId(userId)],
    );
    holdIndividual({
      id: sessionId,
      token,
      userId,
      organizationId: personalOrgId(userId),
      customerId: order.customer.id,
      status: "expired",
      listed: session !== "none",
      closes: 0,
      ...stripeSide,
    });
    return { token, sessionId, reservation };
  }
  /** The same signed-in buyer starts an individual checkout. `native`: with no Rails id. */
  async function buyIndividual(account: "imported" | "native" = "imported") {
    if (account === "imported")
      await pool.query(
        "UPDATE egghead_User SET fields=JSON_SET(fields,'$.legacyRailsUserId',?) WHERE id=?",
        ["rails-" + id, userId],
      );
    return createMembershipCheckout({
      user: { id: userId, email },
      offer: "individual",
      productId: PRO_PRODUCT,
      priceId: PRO_PRODUCT + "-" + interval,
      quantity: 1,
      quotedCents: String(proSeatCents(interval, 1)),
      requestOrigin: MEMBERSHIP_ORIGIN,
      country: "US",
    });
  }
  /** The next individual create is still in Stripe, unlisted, until `meanwhile` ends. */
  function inFlightIndividual(meanwhile: () => Promise<unknown>) {
    holdIndividual({
      id: "cs_live_indiv" + id,
      token: "",
      userId,
      organizationId: personalOrgId(userId),
      customerId: order.customer.id,
      status: "expired",
      listed: false,
      closes: 0,
      onCreate: meanwhile,
    });
  }
  /** The buyer has no saved customer for this merchant account. */
  async function forgetCustomer() {
    await pool.query(
      "DELETE FROM egghead_MerchantCustomer WHERE userId = ? AND merchantAccountId = 'it-preview'",
      [userId],
    );
  }
  async function savedCustomers() {
    const [rows] = await pool.query(
      "SELECT merchantAccountId, identifier, status FROM egghead_MerchantCustomer WHERE userId = ? ORDER BY merchantAccountId",
      [userId],
    );
    return z
      .array(
        z.object({ merchantAccountId: z.string(), identifier: z.string(), status: z.number() }),
      )
      .parse(rows);
  }
  async function intentRow() {
    const [rows] = await pool.query(
      "SELECT state, sessionId, sessionExpiresAt, email FROM egghead_NativeSignupIntent WHERE identityHmac = ?",
      [identityHmac],
    );
    return z
      .array(
        z.object({
          state: z.string(),
          sessionId: z.string().nullable(),
          sessionExpiresAt: z.unknown(),
          email: z.string().nullable(),
        }),
      )
      .parse(rows)[0];
  }
  /** Moves the reservation's pinned expiry by `seconds`, as if pinned earlier. */
  async function shiftExpiry(seconds: number) {
    await pool.query(
      "UPDATE egghead_Organization SET fields = JSON_SET(fields, '$.stripeSubscriptionCheckout.checkoutExpiresAt', JSON_EXTRACT(fields, '$.stripeSubscriptionCheckout.checkoutExpiresAt') + ?) WHERE id = ?",
      [seconds, personalOrgId(userId)],
    );
  }
  /** The reservation as one made before web pinned an expiry. */
  async function unpinExpiry() {
    await pool.query(
      "UPDATE egghead_Organization SET fields = JSON_REMOVE(fields, '$.stripeSubscriptionCheckout.checkoutExpiresAt') WHERE id = ?",
      [personalOrgId(userId)],
    );
  }
  async function marker() {
    const [rows] = await pool.query(
      "SELECT JSON_EXTRACT(fields, '$.stripeSubscriptionCheckout') AS marker FROM egghead_Organization WHERE id = ?",
      [personalOrgId(userId)],
    );
    return z.array(z.object({ marker: z.unknown() })).parse(rows)[0]?.marker ?? null;
  }
  /** Runs once, after the builder answers and before web reads the session. */
  function onceBuilderAnswers(work: () => Promise<unknown>) {
    afterBuilder = work;
  }
  /** Everyone holding a seat on this order's plan. */
  async function seatHolders() {
    const [rows] = await pool.query("SELECT userId FROM egghead_Entitlement WHERE sourceId = ?", [
      checkoutSubscriptionId(order.subscription.id),
    ]);
    return z.array(z.object({ userId: z.string() })).parse(rows);
  }
  const creates = () => calls.filter((call) => call === "POST /v1/checkout/sessions").length;
  /** The distinct attempts behind every session create. */
  const createAttempts = () => new Set(createKeys).size;
  const closes = () => calls.filter((call) => call.endsWith("/expire")).length;
  /** The signed-out buyer asks for an individual checkout: the start's link. */
  async function individualLink() {
    const link = await issueSignupCheckoutLink(db, {
      identityHmac,
      emailNormalized: email,
      now: new Date(),
    });
    assert.equal(link.kind, "issued");
    return link.kind === "issued" ? link.linkToken : "";
  }
  /** The click of a guest who holds this link, with the address routing to `route`. */
  async function clickLink(
    linkToken: string,
    seats = quantity,
    route: "rails" | "cb_new" | "existing_cb_account" = "cb_new",
  ) {
    fixture.route.mockResolvedValue(routed(route));
    return openTeamCheckout({
      buyer: { linkToken },
      quote: quoteFor(seats),
      requestOrigin: MEMBERSHIP_ORIGIN,
    });
  }
  return {
    /** The link that opened this order. It is spent. */
    spentLink: buyer.kind === "guest" ? buyer.linkToken : "",
    clickLink,
    individualLink,
    click,
    buyIndividual,
    inFlightIndividual,
    quoteFor,
    leaveIndividual,
    individual,
    signUp,
    reserve,
    breakBuilderCatalogue,
    ageAttempt,
    intentRow,
    onceBuilderAnswers,
    seatHolders,
    marker,
    identityHmac,
    email,
    userId,
    creates,
    createAttempts,
    individualCreates,
    unpinExpiry,
    shiftExpiry,
    closes,
    decline,
    breakSessionReads,
    deleteCustomer,
    endLater,
    lapse,
    subscribeElsewhere,
    endElsewhere,
    forgetCustomer,
    savedCustomers,
    attempt,
    order,
    actor,
    opened,
    db,
    stripe,
    paymentsAdapter,
    calls,
    sessionExpands,
    pay,
    pause,
  };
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
  const { order, db, actor, opened, attempt, identityHmac } = checkout;
  if (state === "parked") {
    // Nothing in production parks a team order yet, so the state is made here.
    expect(
      await holdPaidTeamOrder(db, { identityHmac, sessionId: opened.id, now: new Date() }),
    ).toBe("held");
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
  const { run, owners, welcomes } = worker(checkout, event, state === "failed");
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
    const secret = linkCodeIn(link.hash);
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
/** The checkout worker for one delivery, with current account lookups. Every
 * run of one worker shares its announcements and welcomes. */
function worker(checkout: Checkout, event: unknown, voidInvoice = false) {
  const { order, db, paymentsAdapter, actor } = checkout;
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
        const provider = getMembershipStripeProvider();
        assert.ok(provider);
        const expanded = await retrieveTeamCheckoutSession(provider, session.id);
        assert.ok(typeof expanded.invoice === "string");
        const invoice = await paymentsAdapter.getInvoice(expanded.invoice);
        return fulfillTeamCheckout(
          session,
          snapshot,
          { ...expanded, invoice: voidInvoice ? { ...invoice, status: "void" } : invoice },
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
              isFormerAddress: async () => false,
              isSuppressed: async () => false,
              isLifted: async () => false,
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
              signInOrigin: async () => MEMBERSHIP_ORIGIN,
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
  return { run, owners, welcomes };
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
const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/fixture";
/** Each call gives the causes `warning=checkout-refused` named since the last one. */
function refusalLog(reason = "contact-support") {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  warn.mockClear();
  return () => {
    const lines = warn.mock.calls.map(([line]) => String(line));
    warn.mockClear();
    return lines
      .filter((line) => line.includes("warning=checkout-refused"))
      .map((line) => {
        expect(line).toContain(`"reason":"${reason}"`);
        return /"cause":"([^"]+)"}$/.exec(line)?.[1];
      });
  };
}
// "/checkout/support" is web's own answer. A builder refusal would throw.
const support = "/checkout/support";
for (const [guest, customer] of [
  [true, "saved"],
  [false, "saved"],
  [false, "new"],
] as const) {
  const buyer = guest
    ? "guest"
    : customer === "new"
      ? "signed-in buyer with no saved customer"
      : "signed-in buyer";
  it(`an undeclined ${buyer} gets the same page back, or starts again with other seats`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    expect(await checkout.click()).toBe(CHECKOUT_URL);
    expect(await checkout.click(6)).toBe(
      teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
    );
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 1]);
    await expect(checkout.click(6)).rejects.toThrow();
    expect(checkout.creates()).toBe(2);
  });
  it(`a declined ${buyer} gets the same page back to try another card`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    checkout.decline();
    expect(await checkout.click()).toBe(CHECKOUT_URL);
    expect(await checkout.click()).toBe(CHECKOUT_URL);
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 0]);
  });
  it(`a declined ${buyer} who changes seats starts again`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    checkout.decline();
    expect(await checkout.click(6)).toBe(
      teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
    );
    expect(checkout.closes()).toBe(1);
    // Reviewed again, the new order gets as far as Stripe.
    await expect(checkout.click(6)).rejects.toThrow();
    expect(checkout.creates()).toBe(2);
  });
  it(`a declined ${buyer} whose session timed out starts again`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    checkout.decline();
    checkout.lapse();
    expect(await checkout.click()).toBe(
      teamPricing({ interval: "annual", quantity: 5 }) + "&expired=1",
    );
    expect(checkout.closes()).toBe(0);
    await expect(checkout.click()).rejects.toThrow();
    expect(checkout.creates()).toBe(2);
  });
  it.each(["active", "incomplete"])(
    `a ${buyer} with another %s plan is stopped before going back, declined or not, or starting again`,
    async (plan) => {
      const checkout = await start("annual", 5, guest, customer);
      const refused = refusalLog();
      checkout.subscribeElsewhere(plan);
      expect(await checkout.click()).toBe(support);
      // Going back to an open session keeps the attempt, and still says why.
      expect(refused()).toEqual(["team-other-billing"]);
      checkout.decline();
      expect(await checkout.click()).toBe(support);
      expect(refused()).toEqual(["team-other-billing"]);
      // Its own session can still be closed. Nothing replaces it.
      expect(await checkout.click(6)).toBe(
        teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
      );
      expect(refused()).toEqual([]);
      expect(await checkout.click(6)).toBe(support);
      expect(refused()).toEqual(["team-other-billing"]);
      expect([checkout.creates(), checkout.closes()]).toEqual([1, 1]);
    },
  );
  it(`a ${buyer} whose earlier plan is over is told apart on the way back to an open session`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    const cause = "team-earlier-plan";
    const refused = refusalLog();
    checkout.subscribeElsewhere("canceled");
    expect(await checkout.click()).toBe(support);
    expect(refused()).toEqual([cause]);
    // Other seats close that session first. Only then is the plan found.
    expect(await checkout.click(6)).toContain("&expired=1");
    expect(refused()).toEqual([]);
    expect(await checkout.click(6)).toBe(support);
    expect(refused()).toEqual([cause]);
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 1]);
  });
  if (!guest)
    it(`a ${buyer} with an ended plan that names someone else isn't taken for its owner`, async () => {
      const checkout = await start("annual", 5, guest, customer);
      const refused = refusalLog();
      checkout.subscribeElsewhere("canceled", { userId: "someone-else" });
      expect(await checkout.click()).toBe(support);
      expect(refused()).toEqual(["team-other-billing"]);
    });
  it(`a ${buyer} coming back to an open session is told why routing refuses`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    const refused = refusalLog();
    expect(await checkout.click(5, { route: "rails" })).toBe(support);
    expect(refused()).toEqual(["live_rails_subscription"]);
    // The session was pinned, so it stays theirs.
    expect((await checkout.intentRow())?.state).toBe("pay_open");
  });
  it(`a ${buyer} whose team order was just paid is stopped, and told or logged why`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    checkout.pay();
    const refused = refusalLog();
    // A guest reads that no payment is needed. A signed-in buyer's payment is already
    // seen by the account checks, which send them to Support.
    const [to, causes] = guest ? ["/signup/thanks", []] : [support, ["held-payment"]];
    expect(await checkout.click()).toBe(to);
    expect(refused()).toEqual(causes);
    expect(await checkout.click(6)).toBe(to);
    expect(refused()).toEqual(causes);
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 0]);
  });
  it(`a ${buyer} whose page opens just as team sales stop doesn't get it`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    const refused = refusalLog();
    checkout.onceBuilderAnswers(async () => vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0"));
    expect(await checkout.click()).toBe(support);
    expect(refused()).toEqual(["team-not-opened"]);
  });
  it(`a ${buyer} who paid a moment ago is stopped, even if the session still reads as open`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    checkout.decline({ subscription: "active", invoices: ["paid"] });
    expect(await checkout.click()).toBe(support);
  });
  it(`a declined ${buyer} waits while the expired session can still be paid, then recovers`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    checkout.decline();
    checkout.lapse({ subscription: "incomplete", invoices: ["open"] });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(checkout.click()).rejects.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("alert=team-expired-still-payable"));
    log.mockRestore();
    // Stripe ends the subscription about a day later. Nobody repairs the attempt.
    checkout.lapse();
    expect(await checkout.click()).toBe(
      teamPricing({ interval: "annual", quantity: 5 }) + "&expired=1",
    );
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 0]);
  });
}
// A refusal after reserving gives the attempt back when it never reached Stripe,
// so the buyer can come back with other seats, or a day later, once the cause clears.
type Refusal = {
  name: string;
  reason: string;
  /** What `warning=checkout-refused` names, when it sends them to Support. */
  cause?: string;
  only?: "guest" | "signed";
  refuse: (checkout: Checkout) => Promise<void>;
  clear?: (checkout: Checkout) => Promise<void> | void;
};
const refusals: Refusal[] = [
  {
    name: "the address now routes elsewhere",
    reason: "identity",
    // Routing's own reason.
    cause: "live_rails_subscription",
    refuse: async (checkout) => {
      expect(await checkout.click(6, { route: "rails" })).toBe(support);
    },
  },
  {
    name: "the address no longer leads to their account",
    reason: "identity",
    cause: "team-identity",
    only: "signed",
    refuse: async (checkout) => {
      expect(await checkout.click(6, { route: "cb_new" })).toBe(support);
    },
  },
  {
    name: "it can't be read whether their old plan still runs",
    reason: "old-plan-unread",
    refuse: async (checkout) => {
      fixture.route.mockRejectedValueOnce(new EndedPlanUnreadError("plans", null));
      expect(await checkout.click(6)).toBe(
        teamPricing({ interval: "annual", quantity: 6 }) + "&error=checkout-retry",
      );
    },
  },
  {
    name: "the address now has an account",
    reason: "sign-in",
    only: "guest",
    refuse: async (checkout) => {
      expect(await checkout.click(6, { route: "existing_cb_account" })).toBe(
        teamSignIn({ interval: "annual", quantity: 6 }),
      );
    },
    // The buyer signs in and buys as themselves.
    clear: (checkout) => checkout.signUp(),
  },
  {
    name: "the Stripe price changed since the quote",
    reason: "price-changed",
    refuse: async (checkout) => {
      expect(await checkout.click(6, { pinned: "price_retired" })).toBe(
        teamPricing({ interval: "annual", quantity: 6 }) + "&error=changed",
      );
    },
  },
  {
    name: "another plan is still unfinished",
    reason: "other-billing",
    cause: "team-other-billing",
    refuse: async (checkout) => {
      checkout.subscribeElsewhere("incomplete");
      expect(await checkout.click(6)).toBe(support);
    },
    clear: (checkout) => checkout.endElsewhere(),
  },
  {
    name: "an earlier plan is over",
    reason: "other-billing",
    cause: "team-earlier-plan",
    refuse: async (checkout) => {
      checkout.subscribeElsewhere("canceled");
      expect(await checkout.click(6)).toBe(support);
    },
    clear: (checkout) => checkout.endElsewhere(),
  },
  {
    name: "a check throws before the builder is asked",
    reason: "error",
    refuse: async (checkout) => {
      vi.stubEnv("SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION", "bpc_unknown");
      await expect(checkout.click(6)).rejects.toThrow();
    },
    clear: () => {
      vi.stubEnv("SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION", "bpc_fixture");
    },
  },
  {
    name: "the builder refuses before pinning the session",
    reason: "error",
    refuse: async (checkout) => {
      checkout.breakBuilderCatalogue();
      await expect(checkout.click(6)).rejects.toThrow();
    },
  },
];
for (const [guest, customer] of [
  [true, "saved"],
  [false, "saved"],
  [false, "new"],
] as const) {
  const buyer = guest
    ? "guest"
    : customer === "new"
      ? "signed-in buyer with no saved customer"
      : "signed-in buyer";
  for (const refusal of refusals) {
    if (refusal.only && (refusal.only === "guest") !== guest) continue;
    for (const later of ["with other seats", "a day later with the same seats"] as const) {
      it(`a ${buyer} refused because ${refusal.name} gets through ${later}`, async () => {
        const checkout = await start("annual", 5, guest, customer);
        // Close the first order, so the next click reserves a new attempt.
        expect(await checkout.click(6)).toBe(
          teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
        );
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          await refusal.refuse(checkout);
          expect(await checkout.intentRow()).toMatchObject({
            state: "pay_expired",
            sessionId: null,
            sessionExpiresAt: null,
            email: null,
          });
          if (!guest) expect(await checkout.marker()).toBeNull();
          expect(warn).toHaveBeenCalledWith(TEAM_ATTEMPT_RELEASED, { reason: refusal.reason });
          expect(
            warn.mock.calls.filter(([line]) => String(line).includes("checkout-refused")),
          ).toEqual(
            refusal.cause
              ? [
                  [
                    `[egghead-subscriptions] warning=checkout-refused {"reason":"contact-support","cause":"${refusal.cause}"}`,
                  ],
                ]
              : [],
          );
          const logged = JSON.stringify(warn.mock.calls);
          for (const secret of [checkout.email, checkout.userId, checkout.identityHmac])
            expect(logged.includes(secret)).toBe(false);
        } finally {
          warn.mockRestore();
        }
        await refusal.clear?.(checkout);
        expect(checkout.creates()).toBe(1);
        if (later === "with other seats") await expect(checkout.click(7)).rejects.toThrow();
        else {
          await checkout.ageAttempt();
          await expect(checkout.click(6)).rejects.toThrow();
        }
        // The new order got as far as Stripe.
        expect(checkout.creates()).toBe(2);
      });
    }
  }
  it(`a ${buyer} whose builder request may have reached Stripe keeps the attempt`, async () => {
    const checkout = await start("annual", 5, guest, customer);
    expect(await checkout.click(6)).toBe(
      teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
    );
    // Pinned, then the create fails: Stripe may still have made the session.
    await expect(checkout.click(6)).rejects.toThrow();
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_opening", sessionId: null });
    expect((await checkout.intentRow())?.sessionExpiresAt).not.toBeNull();
    const refused = refusalLog();
    expect(await checkout.click(7)).toBe(support);
    expect(refused()).toEqual(["team-attempt-blocked"]);
  });
  it(`a ${buyer}'s release and a second tab's pin never both win`, async () => {
    // Each case starts from a closed first order, so the reserve is a new attempt.
    const ready = async () => {
      const checkout = await start("annual", 5, guest, customer);
      expect(await checkout.click(6)).toBe(
        teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
      );
      return { checkout, attempt: await checkout.reserve(7) };
    };
    {
      // The other tab pinned first: nothing is released.
      const { checkout, attempt } = await ready();
      expect(await pinTeamExpiry(checkout.db, attempt, undefined)).toEqual(expect.any(Number));
      expect(await releaseUnpinnedAttempt(checkout.db, attempt)).toBe("pinned");
      expect((await checkout.intentRow())?.state).toBe("pay_opening");
      if (!guest) expect(await checkout.marker()).not.toBeNull();
    }
    {
      // The release came first: the other tab cannot pin, so it cannot reach Stripe.
      const { checkout, attempt } = await ready();
      expect(await releaseUnpinnedAttempt(checkout.db, attempt)).toBe("released");
      expect(await pinTeamExpiry(checkout.db, attempt, undefined)).toBeNull();
      expect((await checkout.intentRow())?.state).toBe("pay_expired");
    }
    {
      // At the same moment: exactly one of them wins.
      const { checkout, attempt } = await ready();
      const [released, pinned] = await Promise.all([
        releaseUnpinnedAttempt(checkout.db, attempt),
        pinTeamExpiry(checkout.db, attempt, undefined),
      ]);
      expect(released).toBe(pinned === null ? "released" : "pinned");
      const won = released === "released";
      expect((await checkout.intentRow())?.state).toBe(won ? "pay_expired" : "pay_opening");
      if (!guest) expect((await checkout.marker()) === null).toBe(won);
    }
  });
}
const runSql = (text: string, ...values: unknown[]) => getEggheadMysqlPool().query(text, values);
/** Nothing of the order changed, and Stripe was asked to open or close nothing. */
async function untouched(checkout: Checkout, work: () => Promise<unknown>) {
  const before = [await checkout.intentRow(), checkout.creates(), checkout.closes()];
  await work();
  expect([await checkout.intentRow(), checkout.creates(), checkout.closes()]).toEqual(before);
}
/** The next click reads the address, and then its first look at the mark fails. The
 * answer proves that it did. */
function breakMarkRead({ db }: Checkout, error: Error) {
  const real = db.transaction.bind(db);
  const spy = vi.spyOn(db, "transaction");
  spy.mockImplementationOnce(real).mockRejectedValueOnce(error);
  onTestFinished(() => spy.mockRestore());
  return () => expect(spy.mock.results[1]?.value).rejects.toBe(error);
}
/** From here on, waits until a click that arrived again has looked once and pauses. */
function pauseBetweenLooks() {
  const timers = vi.spyOn(globalThis, "setTimeout");
  onTestFinished(() => timers.mockRestore());
  return () =>
    vi.waitFor(() => expect(timers.mock.calls.some(([, ms]) => ms === REPEAT_LOOK_MS)).toBe(true), {
      timeout: 5000,
    });
}
/** A Stripe read with the repeat's own limit: two seconds at most, once. */
const limitedRead = (call: readonly unknown[]) =>
  z.object({ timeout: z.number().max(2000), maxNetworkRetries: z.literal(0) }).safeParse(call[2])
    .success;
const never = () => new Promise<never>(() => {});
describe("a guest's team click that arrives again", () => {
  const pricing = teamPricing({ interval: "annual", quantity: 5 });
  const retry = pricing + "&error=checkout-retry";
  const used = pricing + "&error=expired";
  const thanks = "/signup/thanks";
  /** The row while the first click is still opening the page, then as it was. */
  async function stillOpening(checkout: Checkout) {
    const { identityHmac, opened } = checkout;
    await runSql(
      "UPDATE egghead_NativeSignupIntent SET state='pay_opening', sessionId=NULL WHERE identityHmac=?",
      identityHmac,
    );
    return () =>
      runSql(
        "UPDATE egghead_NativeSignupIntent SET state='pay_open', sessionId=? WHERE identityHmac=?",
        opened.id,
        identityHmac,
      );
  }

  it("leads to the page the first one opened", async () => {
    const checkout = await start("annual", 5, true);
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
      // A browser resends up to twice.
      expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
    });
  });

  it("leads back to a page from an earlier visit, as the first one did", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(link)).toBe(CHECKOUT_URL);
      expect(await checkout.clickLink(link)).toBe(CHECKOUT_URL);
      checkout.decline();
      expect(await checkout.clickLink(link)).toBe(CHECKOUT_URL);
    });
  });

  it("two at once both reach the page", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    // Both have read the address before either spends the link.
    const both = gate();
    const product = await fixture.product();
    fixture.product.mockImplementationOnce(async () => {
      await both.passed;
      return product;
    });
    fixture.product.mockImplementationOnce(async () => {
      both.open();
      return product;
    });
    await untouched(checkout, async () => {
      expect(await Promise.all([checkout.clickLink(link), checkout.clickLink(link)])).toEqual([
        CHECKOUT_URL,
        CHECKOUT_URL,
      ]);
    });
  });

  it.each([
    ["a new buyer's", "before it pins the order"],
    ["a new buyer's", "while Stripe makes the page"],
    ["an unfinished order's", "before it pins the order"],
    ["an unfinished order's", "while Stripe makes the page"],
  ])("waits for %s first one held up %s", async (whose, where) => {
    const checkout = await start("annual", 5, true);
    // Back to someone who never ordered, or whose order never reached Stripe.
    await runSql(
      whose === "a new buyer's"
        ? "UPDATE egghead_NativeSignupIntent SET state='started', attempt=0, attemptOrder=NULL, attemptStartedAt=NULL, sessionId=NULL, sessionExpiresAt=NULL WHERE identityHmac=?"
        : "UPDATE egghead_NativeSignupIntent SET state='pay_opening', sessionId=NULL, sessionExpiresAt=NULL WHERE identityHmac=?",
      checkout.identityHmac,
    );
    const link = await checkout.individualLink();
    const creates = checkout.creates();
    const reached = gate();
    const held = gate();
    const hold = async () => {
      reached.open();
      await held.passed;
    };
    if (where === "before it pins the order") {
      const product = await fixture.product();
      fixture.product.mockResolvedValueOnce(product).mockImplementationOnce(async () => {
        await hold();
        return product;
      });
    } else {
      const { sessions } = checkout.stripe.checkout;
      const real = sessions.create.bind(sessions);
      vi.spyOn(sessions, "create").mockImplementationOnce(async (...args) => {
        await hold();
        return real(...args);
      });
    }
    const first = checkout.clickLink(link);
    await reached.passed;
    // The order is on the row from the start, and that is what the repeat goes by.
    const [rows] = await runSql(
      "SELECT state, attemptOrder IS NOT NULL AS ordered, sessionExpiresAt IS NOT NULL AS pinned FROM egghead_NativeSignupIntent WHERE identityHmac=?",
      checkout.identityHmac,
    );
    const pinned = where === "before it pins the order" ? 0 : 1;
    expect(rows).toEqual([{ state: "pay_opening", ordered: 1, pinned }]);
    const ended = vi.fn<() => void>();
    const paused = pauseBetweenLooks();
    const again = checkout.clickLink(link).finally(ended);
    await paused();
    expect(ended).not.toHaveBeenCalled();
    held.open();
    expect(await Promise.all([first, again])).toEqual([CHECKOUT_URL, CHECKOUT_URL]);
    expect(checkout.creates() - creates).toBe(1);
  });

  it("gets the first one's checks again", async () => {
    const checkout = await start("annual", 5, true);
    const link = checkout.spentLink;
    await untouched(checkout, async () => {
      const refused = refusalLog();
      expect(await checkout.clickLink(link, 5, "existing_cb_account")).toBe(
        teamSignIn({ interval: "annual", quantity: 5 }),
      );
      expect(refused()).toEqual([]);
      expect(await checkout.clickLink(link, 5, "rails")).toBe(support);
      expect(refused()).toEqual(["live_rails_subscription"]);
      checkout.subscribeElsewhere("active");
      expect(await checkout.clickLink(link)).toBe(support);
      expect(refused()).toEqual(["team-other-billing"]);
    });
  });

  it("looks again when it can't be read whether their old plan still runs", async () => {
    const checkout = await start("annual", 5, true);
    fixture.route.mockRejectedValueOnce(new EndedPlanUnreadError("plans", null));
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
    });
  });

  it("doesn't get a page that is no longer sold", async () => {
    const checkout = await start("annual", 5, true);
    await untouched(checkout, async () => {
      fixture.product.mockResolvedValueOnce(undefined);
      expect(await checkout.clickLink(checkout.spentLink)).toBe(pricing + "&error=changed");
      expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
      vi.stubEnv("EGGHEAD_TEAM_CHECKOUT_ENABLED", "0");
      expect(await checkout.clickLink(checkout.spentLink)).toBe(support);
    });
  });

  it("for the other kind of plan opens nothing, both ways round", async () => {
    const team = await start("annual", 5, true);
    await untouched(team, async () => {
      expect(await individualClick(team.spentLink)).toEqual({ kind: "link_invalid" });
    });
    const individual = await start("annual", 5, true);
    expect(await individual.click(6)).toContain("&expired=1");
    const link = await individual.individualLink();
    expect(await claimLink(individual, link)).not.toBeNull();
    expect((await individual.intentRow())?.state).toBe("opening");
    const refused = refusalLog();
    await untouched(individual, async () => {
      expect(await individual.clickLink(link)).toBe(support);
    });
    expect(refused()).toEqual(["team-attempt-blocked"]);
  });

  it("waits while the first one is opening the page", async () => {
    const checkout = await start("annual", 5, true);
    const recorded = await stillOpening(checkout);
    const paused = pauseBetweenLooks();
    const again = checkout.clickLink(checkout.spentLink);
    await paused();
    await recorded();
    expect(await again).toBe(CHECKOUT_URL);
    expect(checkout.creates()).toBe(1);
  });

  it("asks for a new try when the first one takes too long", async () => {
    const checkout = await start("annual", 5, true);
    await stillOpening(checkout);
    const warn = vi.spyOn(console, "warn");
    warn.mockClear();
    const began = performance.now();
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(retry);
    });
    const took = performance.now() - began;
    expect(took).toBeGreaterThan(6900);
    expect(took).toBeLessThan(9000);
    expect(warn).not.toHaveBeenCalled();
    // Other seats: that order isn't this click's, so there is nothing to wait for.
    const other = teamPricing({ interval: "annual", quantity: 6 }) + "&error=expired";
    expect(await checkout.clickLink(checkout.spentLink, 6)).toBe(other);
  }, 20_000);

  it.each([
    ["Stripe", { pages: 2, customers: 1 }],
    ["the database", { pages: 1, customers: 1 }],
    ["a check that never answers", { pages: 2, customers: 2 }],
  ])(
    "looks again after one failed read, and says nothing about it: %s",
    async (what, own) => {
      const checkout = await start("annual", 5, true);
      const { sessions } = checkout.stripe.checkout;
      const pages = vi.spyOn(sessions, "retrieve");
      const customers = vi.spyOn(checkout.stripe.customers, "retrieve");
      const warn = vi.spyOn(console, "warn");
      warn.mockClear();
      fixture.route.mockResolvedValue(routed("cb_new"));
      if (what === "Stripe") pages.mockRejectedValueOnce(new Error("synthetic"));
      const failed =
        what === "the database" ? breakMarkRead(checkout, new Error("synthetic")) : null;
      const again = checkout.clickLink(checkout.spentLink);
      if (what === "a check that never answers")
        fixture.route.mockImplementationOnce(() => new Promise(() => {}));
      expect(await again).toBe(CHECKOUT_URL);
      expect(warn).not.toHaveBeenCalled();
      await failed?.();
      // Each of the repeat's own reads has a limit. The rest are the first click's
      // checks, settlePrevious's read of the page among them. Those have no limit of
      // their own: `within` ends them all together.
      expect(pages.mock.calls.slice(0, own.pages).every(limitedRead)).toBe(true);
      expect(customers.mock.calls.slice(0, own.customers).every(limitedRead)).toBe(true);
      expect(pages.mock.calls.filter(limitedRead)).toHaveLength(own.pages);
      expect(customers.mock.calls.filter(limitedRead)).toHaveLength(own.customers);
    },
    20_000,
  );

  it("tries a lock conflict again at once", async () => {
    const checkout = await start("annual", 5, true);
    const deadlock = Object.assign(new Error("synthetic"), { errno: 1213 });
    const failed = breakMarkRead(checkout, deadlock);
    const timers = vi.spyOn(globalThis, "setTimeout");
    onTestFinished(() => timers.mockRestore());
    expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
    await failed();
    // Not a new look, which comes half a second later.
    expect(timers.mock.calls.filter(([, ms]) => ms === REPEAT_LOOK_MS)).toEqual([]);
  });

  it("waits when Stripe can't be read, then says so once in the log", async () => {
    const checkout = await start("annual", 5, true);
    checkout.breakSessionReads();
    const warn = vi.spyOn(console, "warn");
    warn.mockClear();
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(retry);
    });
    expect(warn.mock.calls).toEqual([
      ['[egghead-subscriptions] warning=team-repeat-unread {"type":"StripeAPIError","code":null}'],
    ]);
  }, 20_000);

  it.each(["the click's row", "the price"])(
    "asks for a new try when our database never answers: %s",
    async (what) => {
      const checkout = await start("annual", 5, true);
      let asked = 0;
      if (what === "the price") {
        const product = await fixture.product();
        fixture.product.mockImplementation(() => {
          asked++;
          return never();
        });
        onTestFinished(() => {
          fixture.product.mockReset();
          fixture.product.mockResolvedValue(product);
        });
      } else {
        const real = checkout.db.transaction.bind(checkout.db);
        const spy = vi.spyOn(checkout.db, "transaction");
        spy.mockImplementationOnce(real).mockImplementation(() => {
          asked++;
          return never();
        });
        onTestFinished(() => spy.mockRestore());
      }
      const warn = vi.spyOn(console, "warn");
      warn.mockClear();
      const began = performance.now();
      expect(await checkout.clickLink(checkout.spentLink)).toBe(retry);
      expect(performance.now() - began).toBeLessThan(9000);
      // One read waits for the whole time. No second one starts beside it.
      expect(asked).toBe(1);
      expect(warn.mock.calls).toEqual([
        ['[egghead-subscriptions] warning=team-repeat-unread {"type":null,"code":null}'],
      ]);
      expect([checkout.creates(), checkout.closes()]).toEqual([1, 0]);
    },
    20_000,
  );

  it("for other seats ends where the first one does, once that has closed the page", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    const closed = teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1";
    // Held before Stripe closes the page, so the repeat still finds it open.
    const { sessions } = checkout.stripe.checkout;
    const real = sessions.expire.bind(sessions);
    const reached = gate();
    const held = gate();
    vi.spyOn(sessions, "expire").mockImplementationOnce(async (...args) => {
      reached.open();
      await held.passed;
      return real(...args);
    });
    const first = checkout.clickLink(link, 6);
    await reached.passed;
    const ended = vi.fn<() => void>();
    const paused = pauseBetweenLooks();
    const again = checkout.clickLink(link, 6).finally(ended);
    await paused();
    expect(ended).not.toHaveBeenCalled();
    held.open();
    expect(await Promise.all([first, again])).toEqual([closed, closed]);
    expect(await checkout.clickLink(link, 6)).toBe(closed);
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 1]);
  });

  it("for other seats is reviewed again once Stripe has closed the page, recorded or not", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    const closed = teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1";
    checkout.onceBuilderAnswers(async () => {
      expect((await checkout.intentRow())?.state).toBe("pay_open");
      expect(await checkout.clickLink(link, 6)).toBe(closed);
    });
    expect(await checkout.clickLink(link, 6)).toBe(closed);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 1]);
  });

  it("for other seats never ends on a page for the old ones", async () => {
    const checkout = await start("annual", 5, true);
    // Nobody is closing that page, so after the wait they get to choose again.
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink, 6)).toBe(
        teamPricing({ interval: "annual", quantity: 6 }) + "&error=checkout-retry",
      );
    });
  }, 20_000);

  it("after the page ran out, asks for a new review and closes nothing itself", async () => {
    const checkout = await start("annual", 5, true);
    checkout.lapse();
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(pricing + "&expired=1");
    });
  });

  it("after the payment, says no payment is needed", async () => {
    const checkout = await start("annual", 5, true);
    checkout.pay();
    // Paid at Stripe, and not delivered yet.
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(thanks);
    });
    const { db, identityHmac, opened } = checkout;
    await holdPaidTeamOrder(db, { identityHmac, sessionId: opened.id, now: new Date() });
    expect(await checkout.clickLink(checkout.spentLink)).toBe(thanks);
  });

  it("after the payment, asks about it first, so nothing that changed since hides it", async () => {
    const checkout = await start("annual", 5, true);
    checkout.pay();
    onTestFinished(() => {
      fixture.product.mockReset();
    });
    await untouched(checkout, async () => {
      // The price is no longer sold, or the address now leads elsewhere.
      fixture.product.mockResolvedValueOnce(undefined);
      expect(await checkout.clickLink(checkout.spentLink)).toBe(thanks);
      expect(await checkout.clickLink(checkout.spentLink, 5, "rails")).toBe(thanks);
      expect(await checkout.clickLink(checkout.spentLink, 6)).toBe(thanks);
    });
  });

  it("after the delivery, says no payment is needed", async () => {
    const checkout = await start("annual", 5, true);
    await fulfill(checkout, "paid");
    // Delivery wrote the new account onto the row, and took the address off it.
    const [rows] = await runSql(
      "SELECT state, userId IS NOT NULL AS delivered, email FROM egghead_NativeSignupIntent WHERE identityHmac=?",
      checkout.identityHmac,
    );
    expect(rows).toEqual([{ state: "pay_fulfilled", delivered: 1, email: null }]);
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink, 5, "existing_cb_account")).toBe(thanks);
      expect(await checkout.clickLink(checkout.spentLink, 6, "existing_cb_account")).toBe(thanks);
    });
  });

  it("after a payment for other seats, says no payment is needed, like the first one", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    checkout.pay();
    const refused = refusalLog();
    expect(await checkout.clickLink(link, 6)).toBe(thanks);
    expect(await checkout.clickLink(link, 6)).toBe(thanks);
    expect(refused()).toEqual([]);
    expect([checkout.creates(), checkout.closes()]).toEqual([1, 0]);
    expect((await checkout.intentRow())?.state).toBe("pay_open");
  });

  it.each([
    ["isn't paid", { payment_status: "unpaid" }],
    ["is another order's", { client_reference_id: "another-intent" }],
  ])("a completed page that %s leads to Support, and nothing is closed", async (_case, change) => {
    const checkout = await start("annual", 5, true);
    checkout.pay();
    const { sessions } = checkout.stripe.checkout;
    const real = sessions.retrieve.bind(sessions);
    vi.spyOn(sessions, "retrieve").mockImplementation(async (id: string) =>
      Object.assign(await real(id), change),
    );
    const refused = refusalLog();
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(support);
    });
    expect(refused()).toEqual(["team-previous-session"]);
  });

  it.each([5, 6])(
    "a first click on a completed page that isn't paid leads to Support, and no second page opens: %i seats",
    async (seats) => {
      const checkout = await start("annual", 5, true);
      checkout.pay();
      const { sessions } = checkout.stripe.checkout;
      const real = sessions.retrieve.bind(sessions);
      vi.spyOn(sessions, "retrieve").mockImplementation(async (...args) =>
        Object.assign(await real(...args), { payment_status: "unpaid" }),
      );
      const refused = refusalLog();
      expect(await checkout.click(seats)).toBe(support);
      expect(refused()).toEqual(["team-previous-session"]);
      // With one more new link, too.
      expect(await checkout.click(seats)).toBe(support);
      expect(refused()).toEqual(["team-previous-session"]);
      expect([checkout.creates(), checkout.closes()]).toEqual([1, 0]);
      expect(await checkout.intentRow()).toMatchObject({
        state: "pay_open",
        sessionId: checkout.opened.id,
      });
    },
  );

  it("a payment that lands during the checks leads to the thanks page", async () => {
    const checkout = await start("annual", 5, true);
    const refused = refusalLog();
    await untouched(checkout, async () => {
      const again = checkout.clickLink(checkout.spentLink);
      fixture.route.mockImplementationOnce(async () => {
        checkout.pay();
        return routed("cb_new");
      });
      expect(await again).toBe(thanks);
    });
    expect(refused()).toEqual([]);
  });

  it("a payment that makes a check refuse leads to the thanks page, and logs no refusal", async () => {
    const checkout = await start("annual", 5, true);
    const { subscriptions } = checkout.stripe;
    const real = subscriptions.list.bind(subscriptions);
    // The page still read as open. Then their new plan looks like other billing.
    vi.spyOn(subscriptions, "list").mockImplementation((...args) => {
      checkout.pay();
      return real(...args);
    });
    const refused = refusalLog();
    const pages = vi.spyOn(checkout.stripe.checkout.sessions, "retrieve");
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(thanks);
    });
    expect(refused()).toEqual([]);
    // The last look at Stripe has a limit, too.
    expect(limitedRead(pages.mock.calls.at(-1) ?? [])).toBe(true);
  });

  it("a refusal is logged once when Stripe can't say whether they paid meanwhile", async () => {
    const checkout = await start("annual", 5, true);
    checkout.subscribeElsewhere("active");
    const { subscriptions, checkout: pages } = checkout.stripe;
    const list = subscriptions.list.bind(subscriptions);
    // From the first check that finds the other plan, the page can't be read any more.
    vi.spyOn(subscriptions, "list").mockImplementation((...args) => {
      checkout.breakSessionReads();
      return list(...args);
    });
    const reads = vi.spyOn(pages.sessions, "retrieve");
    const warn = vi.spyOn(console, "warn");
    warn.mockClear();
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(retry);
    });
    expect(reads.mock.calls.length).toBeGreaterThan(5);
    expect(warn.mock.calls).toEqual([
      ['[egghead-subscriptions] warning=team-repeat-unread {"type":"StripeAPIError","code":null}'],
      [
        '[egghead-subscriptions] warning=checkout-refused {"reason":"checkout-retry","cause":"team-other-billing"}',
      ],
    ]);
  }, 20_000);

  it("a refusal whose last read failed once is logged once, when the next look settles it", async () => {
    const checkout = await start("annual", 5, true);
    checkout.subscribeElsewhere("active");
    const { subscriptions, checkout: pages } = checkout.stripe;
    const list = subscriptions.list.bind(subscriptions);
    const reads = vi.spyOn(pages.sessions, "retrieve");
    let failed = false;
    vi.spyOn(subscriptions, "list").mockImplementation((...args) => {
      if (!failed) reads.mockRejectedValueOnce(new Error("synthetic"));
      failed = true;
      return list(...args);
    });
    const refused = refusalLog();
    await untouched(checkout, async () => {
      expect(await checkout.clickLink(checkout.spentLink)).toBe(support);
    });
    expect(failed).toBe(true);
    expect(refused()).toEqual(["team-other-billing"]);
  });

  it("a page that runs out during the checks is reviewed again", async () => {
    const checkout = await start("annual", 5, true);
    await untouched(checkout, async () => {
      const again = checkout.clickLink(checkout.spentLink);
      fixture.route.mockImplementationOnce(async () => {
        checkout.lapse();
        return routed("cb_new");
      });
      expect(await again).toBe(pricing + "&expired=1");
    });
  });

  it("two minutes later finds a used link", async () => {
    const checkout = await start("annual", 5, true);
    const age = (seconds: number) =>
      runSql(
        "UPDATE egghead_VerificationToken SET expires = expires - INTERVAL ? SECOND WHERE token LIKE 'used:%'",
        seconds,
      );
    await age(100);
    expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
    // The end is kept in whole seconds, rounded, so go one past it.
    await age(21);
    expect(await checkout.clickLink(checkout.spentLink)).toBe(used);
  });

  it("with another secret, or once a newer link is sent, leads nowhere", async () => {
    const checkout = await start("annual", 5, true);
    const [intent] = checkout.spentLink.split(".");
    expect(await checkout.clickLink(`${intent}.${"A".repeat(43)}`)).toBe(used);
    expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
    const newer = await checkout.individualLink();
    expect(await checkout.clickLink(checkout.spentLink)).toBe(support);
    // Nothing spent the newer one.
    expect(await checkout.clickLink(newer)).toBe(CHECKOUT_URL);
  });

  it("whose first one was refused finds a used link", async () => {
    const checkout = await start("annual", 5, true);
    expect(await checkout.click(6)).toContain("&expired=1");
    const link = await checkout.individualLink();
    expect(await checkout.clickLink(link, 5, "rails")).toBe(support);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
    expect(await checkout.clickLink(link)).toBe(used);
    expect(checkout.creates()).toBe(1);
  });

  it("never opens a page whose customer is someone else's", async () => {
    const checkout = await start("annual", 5, true);
    expect(await checkout.clickLink(checkout.spentLink)).toBe(CHECKOUT_URL);
    checkout.deleteCustomer();
    expect(await checkout.clickLink(checkout.spentLink)).toBe(used);
    const real = checkout.stripe.customers.retrieve.bind(checkout.stripe.customers);
    vi.spyOn(checkout.stripe.customers, "retrieve").mockImplementation(async (id: string) => {
      const customer = await real(id);
      return Object.assign(customer, { deleted: undefined, email: "other@example.invalid" });
    });
    expect(await checkout.clickLink(checkout.spentLink)).toBe(used);
  });
});
/** A gate one tab holds until another reaches a point. */
function gate() {
  const state: { resolve?: () => void } = {};
  const passed = new Promise<void>((resolve) => {
    state.resolve = resolve;
  });
  return { passed, open: () => state.resolve?.() };
}
it("a signed-in buyer's refused tab releases first, and the other tab on the same order makes no session", async () => {
  const checkout = await start("annual", 5, false, "saved");
  expect(await checkout.click(6)).toBe(
    teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
  );
  const order = {
    buyer: { user: { id: checkout.userId, email: checkout.email } },
    quote: checkout.quoteFor(7),
    requestOrigin: MEMBERSHIP_ORIGIN,
  };
  // Tab A creates the attempt and is refused, but only once tab B has reserved
  // (recovering the same attempt). Tab B waits until tab A has released it.
  const bReserved = gate();
  const aReleased = gate();
  let reads = 0;
  fixture.route.mockImplementation(async () => {
    reads += 1;
    if (reads === 1) {
      await bReserved.passed;
      return { kind: "rails" };
    }
    bReserved.open();
    await aReleased.passed;
    return { kind: "existing_cb_account" };
  });
  const tabA = openTeamCheckout(order).finally(aReleased.open);
  // Let tab A reserve before tab B arrives.
  await vi.waitFor(() => expect(reads).toBe(1));
  const tabB = openTeamCheckout(order);
  expect(await tabA).toBe(support);
  // Tab B got past every web check, then could not pin: the builder was never asked.
  await expect(tabB).rejects.toThrow("Membership payments are unavailable");
  expect(reads).toBe(2);
  expect(checkout.creates()).toBe(1);
  expect(await checkout.intentRow()).toMatchObject({
    state: "pay_expired",
    sessionId: null,
    sessionExpiresAt: null,
  });
  expect(await checkout.marker()).toBeNull();
});
it("a refused signed-in buyer whose mirror changed keeps the attempt and says why", async () => {
  const checkout = await start("annual", 5, false, "saved");
  expect(await checkout.click(6)).toBe(
    teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
  );
  const stranger = paymentMirror(randomUUID());
  fixture.route.mockImplementation(async () => {
    // After reserving, something else replaces this attempt's mirror.
    await getEggheadMysqlPool().query(
      "UPDATE egghead_Organization SET fields = JSON_SET(fields, '$.stripeSubscriptionCheckout', CAST(? AS JSON)) WHERE id = ?",
      [JSON.stringify(stranger), personalOrgId(checkout.userId)],
    );
    return { kind: "rails" };
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(
      await openTeamCheckout({
        buyer: { user: { id: checkout.userId, email: checkout.email } },
        quote: checkout.quoteFor(7),
        requestOrigin: MEMBERSHIP_ORIGIN,
      }),
    ).toBe(support);
    expect(warn).toHaveBeenCalledWith(TEAM_ATTEMPT_KEPT, {
      reason: "identity",
      kept: "mirror-mismatch",
    });
    expect(warn).not.toHaveBeenCalledWith(TEAM_ATTEMPT_RELEASED, expect.anything());
    const logged = JSON.stringify(warn.mock.calls);
    for (const secret of [checkout.email, checkout.userId, checkout.identityHmac])
      expect(logged.includes(secret)).toBe(false);
  } finally {
    warn.mockRestore();
  }
  expect((await checkout.intentRow())?.state).toBe("pay_opening");
  expect(await checkout.marker()).toEqual(stranger);
});
it("two refused tabs on one order release it once, and the second stays quiet", async () => {
  const checkout = await start("annual", 5, false, "saved");
  expect(await checkout.click(6)).toBe(
    teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
  );
  const order = {
    buyer: { user: { id: checkout.userId, email: checkout.email } },
    quote: checkout.quoteFor(7),
    requestOrigin: MEMBERSHIP_ORIGIN,
  };
  // Both tabs reserve the same attempt before either is refused.
  const bothRead = gate();
  let reads = 0;
  fixture.route.mockImplementation(async () => {
    reads += 1;
    if (reads === 2) bothRead.open();
    await bothRead.passed;
    return { kind: "rails" };
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const tabA = openTeamCheckout(order);
    await vi.waitFor(() => expect(reads).toBe(1));
    const tabB = openTeamCheckout(order);
    expect(await Promise.all([tabA, tabB])).toEqual([support, support]);
    expect(warn.mock.calls.filter(([line]) => line === TEAM_ATTEMPT_RELEASED)).toHaveLength(1);
    expect(warn).not.toHaveBeenCalledWith(TEAM_ATTEMPT_KEPT, expect.anything());
  } finally {
    warn.mockRestore();
  }
  expect(checkout.creates()).toBe(1);
  expect((await checkout.intentRow())?.state).toBe("pay_expired");
  expect(await checkout.marker()).toBeNull();
});
it("a release after the pin stays quiet", async () => {
  const checkout = await start("annual", 5, false, "saved");
  expect(await checkout.click(6)).toBe(
    teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
  );
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    // Pinned, then the create fails: the release declines as `pinned`, silently.
    await expect(checkout.click(6)).rejects.toThrow();
    expect(warn).not.toHaveBeenCalledWith(TEAM_ATTEMPT_KEPT, expect.anything());
    expect(warn).not.toHaveBeenCalledWith(TEAM_ATTEMPT_RELEASED, expect.anything());
  } finally {
    warn.mockRestore();
  }
});
it("a signed-in buyer whose click finds no saved customer gets one, then a checkout", async () => {
  const checkout = await start("annual", 5, false, "new");
  expect(await checkout.click(6)).toBe(
    teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
  );
  await checkout.forgetCustomer();
  const made = () => checkout.calls.filter((call) => call === "POST /v1/customers").length;
  const before = made();
  // The builder's per-person key returns the same Stripe customer.
  await expect(checkout.click(7)).rejects.toThrow();
  expect(made()).toBe(before + 1);
  expect(checkout.creates()).toBe(2);
  expect(await checkout.savedCustomers()).toEqual([
    { merchantAccountId: "it-preview", identifier: checkout.order.customer.id, status: 1 },
  ]);
});
it("a customer saved under another merchant account is ignored, and the right one is made", async () => {
  const checkout = await start("annual", 5, false, "saved");
  expect(await checkout.click(6)).toBe(
    teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
  );
  await checkout.forgetCustomer();
  await getEggheadMysqlPool().query(
    "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'other-account','cus_otherAccount',1)",
    ["mc-other-" + checkout.userId, checkout.userId],
  );
  expect(checkout.calls.filter((call) => call === "POST /v1/customers")).toHaveLength(0);
  await expect(checkout.click(7)).rejects.toThrow();
  expect(checkout.calls.filter((call) => call === "POST /v1/customers")).toHaveLength(1);
  expect(checkout.creates()).toBe(2);
  expect(await checkout.savedCustomers()).toEqual([
    { merchantAccountId: "it-preview", identifier: checkout.order.customer.id, status: 1 },
    { merchantAccountId: "other-account", identifier: "cus_otherAccount", status: 1 },
  ]);
});
/** The team order got as far as Stripe. */
const through = async (checkout: Checkout) => {
  await expect(checkout.click(7)).rejects.toThrow();
  expect(checkout.creates()).toBe(2);
  expect(await checkout.marker()).toMatchObject({ paymentVersion: 1 });
};
// A signed-in buyer's old individual checkout is settled from Stripe before a
// team purchase. Each case first closes the buyer's team order, so the next
// click is a new team attempt meeting only the individual reservation.
for (const customer of ["saved", "new"] as const) {
  const buyer = customer === "new" ? "signed-in buyer with a new customer" : "signed-in buyer";
  const ready = async () => {
    const checkout = await start("annual", 5, false, customer);
    expect(await checkout.click(6)).toBe(
      teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
    );
    return checkout;
  };
  /** Support before anything was reserved, with the individual reservation kept. */
  /** Kept, with support sent the reason and a reference that names no one. */
  const kept = async (
    checkout: Checkout,
    token: string,
    log?: { reason: string; sessionId?: string; error?: boolean },
    cause = "team-earlier-checkout",
  ) => {
    const refused = refusalLog();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await checkout.click(7)).toBe(support);
      if (log) {
        const reference = log.sessionId
          ? { reference: checkoutSupportReference(log.sessionId) }
          : {
              reservationFingerprint: createHash("sha256").update(token).digest("hex").slice(0, 12),
            };
        expect(warn).toHaveBeenCalledWith(INDIVIDUAL_RESERVATION_KEPT, {
          reason: log.reason,
          ...reference,
          ...(log.error ? { error: expect.any(Object) } : {}),
        });
        const logged = JSON.stringify(warn.mock.calls);
        for (const secret of [checkout.email, checkout.userId, token, log.sessionId ?? token])
          expect(logged.includes(secret)).toBe(false);
      }
      expect(refused()).toEqual([cause]);
    } finally {
      warn.mockRestore();
    }
    expect(checkout.creates()).toBe(1);
    expect(await checkout.marker()).toMatchObject({ token });
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
  };

  it(`a ${buyer} whose individual checkout expired unpaid gets the team`, async () => {
    const checkout = await ready();
    const { token, sessionId } = await checkout.leaveIndividual({ status: "expired" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await through(checkout);
      expect(warn).toHaveBeenCalledWith(INDIVIDUAL_RESERVATION_CLEARED, { outcome: "expired" });
      const logged = JSON.stringify(warn.mock.calls);
      for (const secret of [checkout.email, checkout.userId, token, sessionId])
        expect(logged.includes(secret)).toBe(false);
    } finally {
      warn.mockRestore();
    }
    expect(checkout.individual()?.closes).toBe(0);
  });
  it(`a ${buyer} whose individual checkout is still open has it closed, then gets the team`, async () => {
    const checkout = await ready();
    await checkout.leaveIndividual({ status: "open" });
    await through(checkout);
    expect(checkout.individual()).toMatchObject({ status: "expired", closes: 1 });
  });
  it(`a ${buyer} who paid for an individual plan that has ended is cleared, then stopped at other billing with nothing stuck`, async () => {
    const checkout = await ready();
    await checkout.leaveIndividual({ status: "complete", plan: "canceled", invoice: "paid" });
    // A past member buying a team goes to support by design; Yolk sets them up.
    expect(await checkout.click(7)).toBe(support);
    expect(checkout.creates()).toBe(1);
    expect(await checkout.marker()).toBeNull();
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
  });
  it(`a ${buyer} whose individual plan is still running keeps the reservation`, async () => {
    const checkout = await ready();
    const { token, sessionId } = await checkout.leaveIndividual({
      status: "complete",
      plan: "active",
    });
    await kept(checkout, token, { reason: "plan-running", sessionId });
  });
  it(`a ${buyer} whose expired individual checkout can still be paid waits, then gets the team once Stripe voids it`, async () => {
    const checkout = await ready();
    const { token, sessionId } = await checkout.leaveIndividual({
      status: "expired",
      plan: "incomplete",
      invoice: "open",
    });
    await kept(checkout, token, { reason: "unpaid-invoice", sessionId });
    const old = checkout.individual();
    assert.ok(old);
    old.plan = "incomplete_expired";
    old.invoice = "void";
    await through(checkout);
  });
  it(`a ${buyer} whose ended individual plan left an uncollectible invoice keeps the reservation`, async () => {
    const checkout = await ready();
    // Stripe can still collect an uncollectible invoice.
    const { token, sessionId } = await checkout.leaveIndividual({
      status: "expired",
      plan: "canceled",
      invoice: "uncollectible",
    });
    await kept(checkout, token, { reason: "unpaid-invoice", sessionId });
  });
  it(`a ${buyer} whose open individual checkout had a card declined has it closed, then gets the team`, async () => {
    const checkout = await ready();
    // A declined card leaves an incomplete subscription on the open session.
    // Builder closes it and answers expired only once Stripe has ended the plan
    // and voided its invoice. Today's web needs no change for this.
    const { token, sessionId } = await checkout.leaveIndividual({
      status: "open",
      plan: "incomplete",
      invoice: "open",
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await through(checkout);
      expect(warn).toHaveBeenCalledWith(INDIVIDUAL_RESERVATION_CLEARED, { outcome: "closed" });
      const logged = JSON.stringify(warn.mock.calls);
      for (const secret of [checkout.email, checkout.userId, token, sessionId])
        expect(logged.includes(secret)).toBe(false);
    } finally {
      warn.mockRestore();
    }
    expect(checkout.individual()).toMatchObject({
      status: "expired",
      plan: "incomplete_expired",
      invoice: "void",
      closes: 1,
    });
  });
  it(`a ${buyer} whose open individual checkout had a card declined keeps the reservation as declined-open if Stripe leaves the plan payable after the close`, async () => {
    const checkout = await ready();
    // Stripe closes the session but never ends the plan or voids the invoice.
    const { token, sessionId } = await checkout.leaveIndividual({
      status: "open",
      plan: "incomplete",
      invoice: "open",
      staysPayable: true,
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await kept(checkout, token, { reason: "declined-open", sessionId, error: true });
      expect(error.mock.calls.flat().join(" ")).toContain("alert=individual-expired-still-payable");
    } finally {
      error.mockRestore();
    }
    expect(checkout.individual()?.closes).toBe(1);
  });
  it(`a ${buyer} whose individual create returns after a team click cleared it gets no link`, async () => {
    const checkout = await ready();
    let teamClick: unknown;
    checkout.inFlightIndividual(async () => {
      // Stripe is still making the session past its two minutes and does not list
      // it yet, so the team click finds no session and clears the reservation.
      await getEggheadMysqlPool().query(
        "UPDATE egghead_Organization SET fields = JSON_SET(fields, '$.stripeSubscriptionCheckout.pendingUntil', ?) WHERE id = ?",
        [Math.floor(Date.now() / 1000) - 1, personalOrgId(checkout.userId)],
      );
      teamClick = await checkout.click(7).catch((error: unknown) => error);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The late reply cannot be stored, so the buyer never gets its link.
      await expect(checkout.buyIndividual()).rejects.toThrow(
        "Subscription checkout reservation changed before the session was stored.",
      );
      // The team click cleared the reservation, then got past the settle step to
      // its own create, which this fixture stops.
      expect(warn).toHaveBeenCalledWith(INDIVIDUAL_RESERVATION_CLEARED, { outcome: "no-session" });
    } finally {
      warn.mockRestore();
    }
    expect(teamClick).toBeInstanceOf(Error);
    expect(String(teamClick)).toContain("Membership payments are unavailable");
    expect(await checkout.marker()).toMatchObject({ paymentVersion: 1 });
  });
  it(`a ${buyer} whose individual checkout is a moment old is asked to try again`, async () => {
    const checkout = await ready();
    const { token } = await checkout.leaveIndividual({ session: "none", age: 30 });
    expect(await checkout.click(7)).toBe(
      teamPricing({ interval: "annual", quantity: 7 }) + "&error=checkout-pending",
    );
    expect(await checkout.marker()).toMatchObject({ token });
    expect(checkout.creates()).toBe(1);
  });
  it(`a ${buyer} whose individual checkout never reached Stripe gets the team`, async () => {
    const checkout = await ready();
    await checkout.leaveIndividual({ session: "none" });
    await through(checkout);
  });
  it(`a ${buyer} whose individual checkout lost Stripe's reply is settled from the session Stripe made`, async () => {
    const checkout = await ready();
    await checkout.leaveIndividual({ session: "lost", status: "open" });
    await through(checkout);
    expect(checkout.individual()?.closes).toBe(1);
  });
  it(`a ${buyer} whose lost individual session was paid keeps the reservation`, async () => {
    const checkout = await ready();
    const { token, sessionId } = await checkout.leaveIndividual({
      session: "lost",
      status: "complete",
      plan: "active",
    });
    await kept(checkout, token, { reason: "plan-running", sessionId });
  });
  it.each([
    ["more sessions than one page", { listMore: true }, "unreadable-history", false],
    ["no permission to list sessions", { listFails: true }, "stripe-error", true],
  ] as const)(
    `a ${buyer} whose session list shows %s keeps the reservation`,
    async (_, failure, reason, error) => {
      const checkout = await ready();
      const { token } = await checkout.leaveIndividual({ session: "lost", ...failure });
      await kept(checkout, token, { reason, error });
    },
  );
  it(`a ${buyer} whose saved-customer read fails is kept as unexpected, not a Stripe error`, async () => {
    const checkout = await ready();
    const { token } = await checkout.leaveIndividual({ session: "lost", status: "expired" });
    const services = fixture.services();
    assert.ok(services);
    fixture.services.mockReturnValue({
      ...services,
      adapter: {
        ...services.adapter,
        getMerchantProductForProductId: async () => {
          throw new Error("connection lost");
        },
      },
    });
    await kept(checkout, token, { reason: "unexpected-error", error: true });
  });
  it(`a ${buyer} whose Pro product has no merchant account keeps the reservation, with its own reason`, async () => {
    const checkout = await ready();
    const { token } = await checkout.leaveIndividual({ session: "lost", status: "expired" });
    const services = fixture.services();
    assert.ok(services);
    fixture.services.mockReturnValue({
      ...services,
      adapter: { ...services.adapter, getMerchantProductForProductId: async () => null },
    });
    await kept(checkout, token, { reason: "no-merchant-account" });
  });
  it(`a ${buyer} whose reservation can't be read is kept, logged as unexpected and naming nothing`, async () => {
    const checkout = await ready();
    const { token, sessionId } = await checkout.leaveIndividual({ status: "expired" });
    const services = fixture.services();
    assert.ok(services);
    const read = vi
      .spyOn(getMembershipDatabase(), "transaction")
      .mockRejectedValueOnce(new Error("connection lost"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        await settleIndividualReservation(services, {
          userId: checkout.userId,
          organizationId: personalOrgId(checkout.userId),
        }),
      ).toBe("support");
      expect(warn.mock.calls).toEqual([
        [INDIVIDUAL_RESERVATION_KEPT, { reason: "unexpected-error", error: expect.any(Object) }],
      ]);
      const logged = JSON.stringify(warn.mock.calls);
      for (const secret of [checkout.email, checkout.userId, token, sessionId])
        expect(logged.includes(secret)).toBe(false);
    } finally {
      warn.mockRestore();
      read.mockRestore();
    }
    expect(await checkout.marker()).toMatchObject({ token });
  });
  it(`a ${buyer} whose individual checkout is paid just before the close keeps the reservation`, async () => {
    const checkout = await ready();
    const { token, sessionId } = await checkout.leaveIndividual({
      status: "open",
      payBeforeClose: true,
    });
    await kept(checkout, token, { reason: "plan-running", sessionId });
    expect(checkout.individual()?.closes).toBe(0);
  });
  it(`a ${buyer} whose individual reservation is replaced mid-way keeps the newer one`, async () => {
    const checkout = await ready();
    const newer = randomUUID();
    await checkout.leaveIndividual({ status: "expired" });
    const old = checkout.individual();
    assert.ok(old);
    old.onRead = () =>
      getEggheadMysqlPool().query(
        "UPDATE egghead_Organization SET fields = JSON_SET(fields, '$.stripeSubscriptionCheckout.token', ?) WHERE id = ?",
        [newer, personalOrgId(checkout.userId)],
      );
    await kept(checkout, newer);
  });
  it(`a ${buyer} whose individual session belongs to another reservation keeps it`, async () => {
    const checkout = await ready();
    const { token, sessionId } = await checkout.leaveIndividual({ status: "expired" });
    const old = checkout.individual();
    assert.ok(old);
    old.token = randomUUID();
    await kept(checkout, token, { reason: "not-this-reservation", sessionId });
  });
  it(`a ${buyer} with an older or unrecognised reservation goes to support as before`, async () => {
    const checkout = await ready();
    const { token } = await checkout.leaveIndividual({ legacy: true });
    await kept(checkout, token, undefined, "team-attempt-blocked");
    expect(checkout.calls.some((call) => call.includes("cs_live_indiv"))).toBe(false);
    // Another attempt's team mirror is left alone too.
    const mirror = paymentMirror(randomUUID());
    await getEggheadMysqlPool().query(
      "UPDATE egghead_Organization SET fields = JSON_SET(fields, '$.stripeSubscriptionCheckout', CAST(? AS JSON)) WHERE id = ?",
      [JSON.stringify(mirror), personalOrgId(checkout.userId)],
    );
    expect(await checkout.click(7)).toBe(support);
    expect(await checkout.marker()).toEqual(mirror);
  });
  it(`two requests from a ${buyer} settle the same individual checkout once`, async () => {
    const checkout = await ready();
    await checkout.leaveIndividual({ status: "open" });
    const services = getMembershipServices();
    assert.ok(services);
    const owner = { userId: checkout.userId, organizationId: personalOrgId(checkout.userId) };
    const results = await Promise.all([
      settleIndividualReservation(services, owner),
      settleIndividualReservation(services, owner),
    ]);
    expect(results).toEqual(["proceed", "proceed"]);
    expect(await checkout.marker()).toBeNull();
    expect(checkout.individual()).toMatchObject({ status: "expired", closes: 1 });
  });
}
/** Values no log line may carry: the address, identity, team session and pin,
 * and the user or the link. */
function expectNoSecrets(
  warn: { mock: { calls: unknown[][] } },
  checkout: Checkout,
  more: readonly string[],
) {
  const logged = JSON.stringify(warn.mock.calls);
  for (const value of [
    checkout.email,
    checkout.identityHmac,
    checkout.opened.id,
    checkout.attempt.pin.id,
    ...more,
  ]) {
    expect(value.length).toBeGreaterThan(8);
    expect(logged.includes(value)).toBe(false);
  }
}
const linkSecrets = (link: string) => [link, link.split(".")[1] ?? link];
// A signed-in buyer's abandoned team checkout is settled before an individual
// checkout, which otherwise reads the team mirror as "pending" for good.
for (const customer of ["saved", "new"] as const) {
  const buyer = customer === "new" ? "signed-in buyer with a new customer" : "signed-in buyer";
  const pending = { status: "refused", reason: "checkout-pending" };
  /** The individual order got past its reservation, as far as Stripe's create:
   * this fixture models only the first order, so that create is refused. */
  const reachesIndividualCreate = async (
    checkout: Checkout,
    account?: Parameters<Checkout["buyIndividual"]>[0],
  ) => {
    const result = await checkout.buyIndividual(account).catch((error: unknown) => error);
    expect(result).not.toEqual(pending);
    expect(checkout.creates()).toBe(2);
    expect(await checkout.marker()).toMatchObject({ version: 2, productId: PRO_PRODUCT });
  };
  it(`a ${buyer} who left a team checkout open has it closed, then reaches the individual payment`, async () => {
    const checkout = await start("annual", 5, false, customer);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await reachesIndividualCreate(checkout);
      expect(warn).toHaveBeenCalledWith(TEAM_ATTEMPT_SETTLED, { outcome: "closed" });
      expectNoSecrets(warn, checkout, [checkout.userId]);
    } finally {
      warn.mockRestore();
    }
    expect(checkout.closes()).toBe(1);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
  });
  it(`a ${buyer} the old site never had reaches the individual payment, unless it bills the address`, async () => {
    const checkout = await start("annual", 5, false, customer);
    fixture.route.mockResolvedValue({ kind: "rails", reason: "live_rails_subscription" });
    expect(await checkout.buyIndividual("native")).toEqual({
      status: "refused",
      reason: "billing-elsewhere",
    });
    expect(checkout.creates()).toBe(1);
    fixture.route.mockResolvedValue({ kind: "existing_cb_account" });
    await reachesIndividualCreate(checkout, "native");
  });
  it(`a ${buyer} the old site never had can come back to their team checkout`, async () => {
    const checkout = await start("annual", 5, false, customer);
    expect(await checkout.click(5, { native: true })).toBe(CHECKOUT_URL);
  });
  it(`a ${buyer} whose team card was declined has it closed, then reaches the individual payment`, async () => {
    const checkout = await start("annual", 5, false, customer);
    // A declined card leaves an incomplete plan on the buyer's own customer.
    checkout.decline();
    await reachesIndividualCreate(checkout);
    expect(checkout.closes()).toBe(1);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
  });
  it(`a ${buyer} whose declined team plan ends a moment after the close still reaches the individual payment`, async () => {
    const checkout = await start("annual", 5, false, customer);
    checkout.decline();
    checkout.endLater(2);
    await reachesIndividualCreate(checkout);
    expect(checkout.closes()).toBe(1);
  });
  it(`a ${buyer} whose declined team plan has not ended yet is asked to try again, then reaches the individual payment`, async () => {
    const checkout = await start("annual", 5, false, customer);
    checkout.decline();
    checkout.endLater(99);
    // Builder refuses the close while the plan is still ending. Not
    // billing-elsewhere: the attempt stays open, and a retry works once Stripe
    // ends the plan.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(await checkout.buyIndividual()).toEqual(pending);
      expect(warn).toHaveBeenCalledWith(
        TEAM_ATTEMPT_LEFT,
        expect.objectContaining({ reason: "close-refused" }),
      );
      expectNoSecrets(warn, checkout, [checkout.userId]);
    } finally {
      warn.mockRestore();
    }
    expect(checkout.closes()).toBe(1);
    expect((await checkout.intentRow())?.state).toBe("pay_open");
    checkout.endLater(0);
    await reachesIndividualCreate(checkout);
    // The retry reads the closed session once; it never closes it again.
    expect(checkout.closes()).toBe(1);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
  });
  it(`a ${buyer} whose team session was paid during the close is refused individually`, async () => {
    const checkout = await start("annual", 5, false, customer);
    // Paid while the session still reads open: builder will not close it.
    checkout.decline({ subscription: "active", invoices: ["paid"] });
    // The billing check still runs after the settle, and stops a second payment.
    expect(await checkout.buyIndividual()).toEqual({
      status: "refused",
      reason: "billing-elsewhere",
    });
    expect(checkout.creates()).toBe(1);
  });
  it(`a ${buyer} whose team checkout timed out reaches the individual payment`, async () => {
    const checkout = await start("annual", 5, false, customer);
    checkout.lapse();
    await reachesIndividualCreate(checkout);
    expect(checkout.closes()).toBe(0);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
  });
  it(`a ${buyer} whose team attempt never reached Stripe reaches the individual payment`, async () => {
    const checkout = await start("annual", 5, false, customer);
    expect(await checkout.click(6)).toBe(
      teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
    );
    // A request that died between reserving and pinning.
    await checkout.reserve(7);
    await reachesIndividualCreate(checkout);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
  });
  it(`a ${buyer} whose team create may have reached Stripe still waits`, async () => {
    const checkout = await start("annual", 5, false, customer);
    expect(await checkout.click(6)).toBe(
      teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
    );
    const attempt = await checkout.reserve(7);
    expect(await pinTeamExpiry(checkout.db, attempt, undefined)).toEqual(expect.any(Number));
    expect(await checkout.buyIndividual()).toEqual(pending);
    expect(await checkout.marker()).toMatchObject({ paymentVersion: 1, token: attempt.pin.id });
    expect(checkout.creates()).toBe(1);
  });
  it(`a ${buyer} holding another attempt's team mirror still waits`, async () => {
    const checkout = await start("annual", 5, false, customer);
    const stranger = paymentMirror(randomUUID());
    await getEggheadMysqlPool().query(
      "UPDATE egghead_Organization SET fields = JSON_SET(fields, '$.stripeSubscriptionCheckout', CAST(? AS JSON)) WHERE id = ?",
      [JSON.stringify(stranger), personalOrgId(checkout.userId)],
    );
    expect(await checkout.buyIndividual()).toEqual(pending);
    expect(await checkout.marker()).toEqual(stranger);
    expect(checkout.closes()).toBe(0);
  });
  it(`a ${buyer}'s team request the individual checkout released can't pin or open a session`, async () => {
    const checkout = await start("annual", 5, false, customer);
    expect(await checkout.click(6)).toBe(
      teamPricing({ interval: "annual", quantity: 6 }) + "&expired=1",
    );
    // A team request between its reserve and its pin.
    const attempt = await checkout.reserve(7);
    await reachesIndividualCreate(checkout);
    expect(await pinTeamExpiry(checkout.db, attempt, undefined)).toBeNull();
    expect(checkout.creates()).toBe(2);
    expect(await checkout.marker()).toMatchObject({ version: 2, productId: PRO_PRODUCT });
  });
  it(`a second individual click from a ${buyer} while the first create is in flight waits`, async () => {
    const checkout = await start("annual", 5, false, customer);
    let second: unknown = null;
    checkout.inFlightIndividual(async () => {
      second = await checkout.buyIndividual().catch((error: unknown) => error);
    });
    const reservedAt = Math.floor(Date.now() / 1000);
    expect(await checkout.buyIndividual()).toMatchObject({ status: "ready" });
    // The second click waits, or replays the same attempt's create under its
    // own idempotency key, which Stripe answers with the session it made.
    // Never a second individual attempt.
    expect(second).not.toBeNull();
    expect(checkout.createAttempts()).toBe(2);
    // The attempt pinned its expiry when it was reserved: 35 minutes.
    const [asked] = checkout.individual()?.expiries ?? [];
    assert.ok(asked);
    expect(Math.abs(asked - (reservedAt + CHECKOUT_SESSION_SECONDS))).toBeLessThanOrEqual(5);
    expect(await checkout.marker()).toMatchObject({ checkoutExpiresAt: asked });
    // Every create of this one attempt, a replay included, asked for that value.
    const sent = checkout.individualCreates;
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent.map((create) => create.attempt)).size).toBe(1);
    expect(sent.map((create) => create.expiresAt)).toEqual(sent.map(() => asked));
  });
  it(`a ${buyer}'s create that failed is replayed with the same expiry`, async () => {
    const checkout = await start("annual", 5, false, customer);
    checkout.inFlightIndividual(async () => {
      throw new Error("Stripe is unavailable");
    });
    await checkout.buyIndividual().catch(() => null);
    // Pinned a minute earlier: the replay must send the stored value, not a new one.
    await checkout.shiftExpiry(-60);
    checkout.inFlightIndividual(async () => {});
    expect(await checkout.buyIndividual()).toMatchObject({ status: "ready" });
    const sent = checkout.individualCreates;
    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    assert.ok(first && second && first.expiresAt);
    expect(second).toEqual({ attempt: first.attempt, expiresAt: first.expiresAt - 60 });
    expect(await checkout.marker()).toMatchObject({ checkoutExpiresAt: first.expiresAt - 60 });
  });
  it(`a ${buyer}'s reservation from before the pin replays its create without an expiry`, async () => {
    const checkout = await start("annual", 5, false, customer);
    checkout.inFlightIndividual(async () => {
      throw new Error("Stripe is unavailable");
    });
    await checkout.buyIndividual().catch(() => null);
    await checkout.unpinExpiry();
    checkout.inFlightIndividual(async () => {});
    expect(await checkout.buyIndividual()).toMatchObject({ status: "ready" });
    const sent = checkout.individualCreates;
    expect(sent).toHaveLength(2);
    const [first, second] = sent;
    assert.ok(first && second && first.expiresAt);
    // The retry is built from the reservation alone, which now holds no
    // expiry, as one made before web pinned it: it asks for none.
    expect(second).toEqual({ attempt: first.attempt, expiresAt: 0 });
    expect(await checkout.marker()).not.toHaveProperty("checkoutExpiresAt");
  });
  // A reservation now lapses with its 35-minute session, not after 24 hours.
  // The billing check before every reservation still stops a second payment.
  for (const [what, left] of [
    ["was paid", { status: "complete", plan: "active", invoice: "paid" }],
    ["had a card declined", { status: "expired", plan: "incomplete", invoice: "open" }],
  ] as const)
    it(`a ${buyer} whose individual session ran out and ${what}, before any webhook, can't start a second checkout`, async () => {
      const checkout = await start("annual", 5, false, customer);
      checkout.lapse();
      await checkout.leaveIndividual({ ...left, age: CHECKOUT_SESSION_SECONDS + 600 });
      expect(await checkout.buyIndividual()).toEqual({
        status: "refused",
        reason: "billing-elsewhere",
      });
      expect(checkout.individualCreates).toEqual([]);
    });
  it(`a team click from a ${buyer} while the individual create is in flight opens no team session`, async () => {
    const checkout = await start("annual", 5, false, customer);
    let teamClick: unknown = null;
    checkout.inFlightIndividual(async () => {
      teamClick = await checkout.click(6).catch((error: unknown) => error);
    });
    expect(await checkout.buyIndividual()).toMatchObject({ status: "ready" });
    expect(String(teamClick)).not.toContain("checkout.stripe.com");
    // The first team session and the individual one: no new team attempt.
    expect(checkout.createAttempts()).toBe(2);
  });
  it(`a ${buyer} whose team row belongs to another user waits, and nothing is closed`, async () => {
    const checkout = await start("annual", 5, false, customer);
    await getEggheadMysqlPool().query(
      "UPDATE egghead_NativeSignupIntent SET userId = 'someone-else' WHERE identityHmac = ?",
      [checkout.identityHmac],
    );
    expect(await checkout.buyIndividual()).toEqual(pending);
    expect(checkout.closes()).toBe(0);
  });
  it(`a ${buyer} whose team session completed is refused a second payment`, async () => {
    const checkout = await start("annual", 5, false, customer);
    checkout.pay();
    // The paid order is the earlier-payment check's to answer: Support.
    expect(await checkout.buyIndividual()).toEqual({
      status: "refused",
      reason: "contact-support",
    });
    expect(checkout.creates()).toBe(1);
  });
  it(`a ${buyer} whose refused close leaves a session that can't be read waits`, async () => {
    const checkout = await start("annual", 5, false, customer);
    checkout.decline();
    checkout.endLater(99);
    checkout.onceBuilderAnswers(async () => checkout.breakSessionReads());
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await checkout.buyIndividual()).toEqual(pending);
    expect(checkout.creates()).toBe(1);
  });
}
// A signed-out buyer's team checkout, left open or declined, is settled before
// their individual link is claimed. Before, every individual link read
// "This link has expired" while that team attempt stood.
/** That link's click, up to the claim: settle the team attempt first. */
async function settleGuest(linkToken: string) {
  const services = getMembershipServices();
  assert.ok(services);
  return settleGuestTeamAttempt(services, linkToken, new Date());
}
/** The same link, posted by the individual form. */
const individualClick = (linkToken: string) => {
  fixture.route.mockResolvedValue(routed("cb_new"));
  return continueSignupCheckout(
    {
      linkToken,
      selection: {
        priceId: PRO_PRODUCT + "-annual",
        quotedCents: String(proSeatCents("annual", 1)),
        plan: "annual",
        origin: MEMBERSHIP_ORIGIN,
        country: "US",
      },
    },
    runtimeSignupCheckoutDeps(MEMBERSHIP_ORIGIN),
  );
};
const claimLink = (checkout: Checkout, linkToken: string) =>
  claimSignupCheckoutLink(checkout.db, { linkToken, now: new Date() });
/** The click as the route runs it: the live settle and claim, with the route
 * and the open recorded. */
function guestClick(checkout: Checkout, link: string) {
  const live = runtimeSignupCheckoutDeps(MEMBERSHIP_ORIGIN);
  const steps: string[] = [];
  const deps: SignupCheckoutDeps = {
    ...live,
    claim: async (token, now) => {
      steps.push(`claim after ${checkout.closes()} close(s)`);
      return live.claim(token, now);
    },
    route: async () => ({ kind: "cb_new" }),
    restart: async () => {
      steps.push("restart");
    },
    open: async (claimed) => {
      steps.push(`open attempt ${claimed.attempt}`);
      return {
        kind: "opened",
        session: {
          id: "cs_live_next",
          url: "https://checkout.stripe.com/c/pay/next",
          expiresAt: new Date(),
        },
      };
    },
  };
  const selection = {
    priceId: "egghead-pro-monthly",
    quotedCents: "2500",
    plan: "monthly",
    origin: MEMBERSHIP_ORIGIN,
    country: "US",
  } as const;
  return { steps, run: () => continueSignupCheckout({ linkToken: link, selection }, deps) };
}
/** Another click or the team page closes the team session first, as the live
 * close does: recording that expiry clears the row's email and ends it. */
async function recordClose(checkout: Checkout) {
  const services = getMembershipServices();
  assert.ok(services);
  expect(
    await closeTeamAttempt(
      services,
      checkout.attempt,
      checkout.opened.id,
      { email: checkout.email },
      null,
    ),
  ).toBe("pay_expired");
  expect(await checkout.intentRow()).toMatchObject({ state: "pay_expired", email: null });
}
/** The click with the live route's own open, billing check included. */
function guestClickToStripe(
  link: string,
  plan: "annual" | "monthly" = "annual",
  cents: number = proSeatCents(plan, 1),
) {
  const live = runtimeSignupCheckoutDeps(MEMBERSHIP_ORIGIN);
  const deps: SignupCheckoutDeps = { ...live, route: async () => ({ kind: "cb_new" }) };
  const selection = {
    priceId: `${PRO_PRODUCT}-${plan}`,
    quotedCents: String(cents),
    plan,
    origin: MEMBERSHIP_ORIGIN,
    country: "US",
  } as const;
  return continueSignupCheckout({ linkToken: link, selection }, deps).catch(
    (error: unknown) => error,
  );
}
async function suppress(identityHmac: string) {
  await getEggheadMysqlPool().query(
    "INSERT INTO egghead_ErasureSuppression (hmac, source, createdAt) VALUES (?, 'test', UTC_TIMESTAMP(3))",
    [identityHmac],
  );
}
describe("a signed-out buyer's team checkout before an individual link", () => {
  it("closes an abandoned team checkout, then the link opens a fresh attempt", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await settleGuest(link)).toBe("proceed");
      expect(warn).toHaveBeenCalledWith(GUEST_TEAM_ATTEMPT_SETTLED, {
        outcome: "closed",
        reopened: true,
      });
      expectNoSecrets(warn, checkout, linkSecrets(link));
    } finally {
      warn.mockRestore();
    }
    expect(checkout.closes()).toBe(1);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
    const claimed = await claimLink(checkout, link);
    expect(claimed).toMatchObject({ attempt: 2, step: { kind: "open" } });
    expect(await checkout.intentRow()).toMatchObject({ state: "opening", sessionId: null });
  });
  it("closes a declined team checkout, then the link opens a fresh attempt", async () => {
    const checkout = await start("annual", 5, true);
    checkout.decline();
    const link = await checkout.individualLink();
    expect(await settleGuest(link)).toBe("proceed");
    expect(checkout.closes()).toBe(1);
    expect(await claimLink(checkout, link)).toMatchObject({ attempt: 2 });
  });
  it("waits while the declined team plan is still ending, and the same link works after", async () => {
    const checkout = await start("annual", 5, true);
    checkout.decline();
    checkout.endLater(99);
    const link = await checkout.individualLink();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await settleGuest(link)).toBe("pending");
      expect(warn).toHaveBeenCalledWith(
        GUEST_TEAM_ATTEMPT_LEFT,
        expect.objectContaining({ reason: "close-refused" }),
      );
      expectNoSecrets(warn, checkout, linkSecrets(link));
    } finally {
      warn.mockRestore();
    }
    expect((await checkout.intentRow())?.state).toBe("pay_open");
    checkout.endLater(0);
    expect(await settleGuest(link)).toBe("proceed");
    // The retry reads the closed session once; it never closes it again.
    expect(checkout.closes()).toBe(1);
    expect(await claimLink(checkout, link)).toMatchObject({ attempt: 2 });
  });
  it("never opens a second checkout for a team session paid during the close", async () => {
    const checkout = await start("annual", 5, true);
    // Paid while the session still reads open: builder will not close it.
    checkout.decline({ subscription: "active", invoices: ["paid"] });
    const link = await checkout.individualLink();
    expect(await settleGuest(link)).toBe("paid");
    expect((await checkout.intentRow())?.state).toBe("pay_open");
    // The link is not spent, and the claim still refuses the open team attempt.
    expect(await claimLink(checkout, link)).toBeNull();
  });
  it("never opens a second checkout for a team session already paid", async () => {
    const checkout = await start("annual", 5, true);
    checkout.pay();
    const link = await checkout.individualLink();
    expect(await settleGuest(link)).toBe("paid");
    expect(checkout.closes()).toBe(0);
    expect(await claimLink(checkout, link)).toBeNull();
  });
  it("waits while a team create may still be in flight", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    // No session recorded yet: the create may still reach Stripe.
    await getEggheadMysqlPool().query(
      "UPDATE egghead_NativeSignupIntent SET state = 'pay_opening', sessionId = NULL WHERE identityHmac = ?",
      [checkout.identityHmac],
    );
    expect(await settleGuest(link)).toBe("pending");
    expect(checkout.closes()).toBe(0);
    expect(await claimLink(checkout, link)).toBeNull();
  });
  it("never opens a checkout for a team payment that arrived and is held", async () => {
    await mapInOrder(["paid_pending", "pay_parked"], async (state) => {
      const checkout = await start("annual", 5, true);
      const link = await checkout.individualLink();
      await getEggheadMysqlPool().query(
        "UPDATE egghead_NativeSignupIntent SET state = ? WHERE identityHmac = ?",
        [state, checkout.identityHmac],
      );
      expect(await settleGuest(link)).toBe("paid");
      expect(checkout.closes()).toBe(0);
      expect(await claimLink(checkout, link)).toBeNull();
    });
  });
  it("two clicks at once open at most one checkout", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    // Each click settles, then claims, while the other may be anywhere.
    const click = async () =>
      (await settleGuest(link)) === "proceed" ? claimLink(checkout, link) : null;
    const claims = await Promise.all([click(), click()]);
    expect(claims.filter((claimed) => claimed !== null)).toHaveLength(1);
    expect(await checkout.intentRow()).toMatchObject({ state: "opening", sessionId: null });
  });
  it("a forged link with a real intent id settles nothing, and its claim fails", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    const [intentId] = link.split(".");
    const forged = `${intentId}.${"A".repeat(43)}`;
    expect(await settleGuest(forged)).toBe("proceed");
    expect(await claimLink(checkout, forged)).toBeNull();
    expect(checkout.closes()).toBe(0);
    expect((await checkout.intentRow())?.state).toBe("pay_open");
  });
  it("a close another click records while this one waits leaves the same link working", async () => {
    const checkout = await start("annual", 5, true);
    checkout.decline();
    checkout.endLater(99);
    const link = await checkout.individualLink();
    expect(await settleGuest(link)).toBe("pending");
    // The plan ends, and another click closes the session first. Recording that
    // expiry clears the row's email and ends it.
    checkout.endLater(0);
    const services = getMembershipServices();
    assert.ok(services);
    expect(
      await closeTeamAttempt(
        services,
        checkout.attempt,
        checkout.opened.id,
        { email: checkout.email },
        null,
      ),
    ).toBe("pay_expired");
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_expired", email: null });
    expect(await settleGuest(link)).toBe("proceed");
    expect(await checkout.intentRow()).toMatchObject({ email: checkout.email });
    expect(await claimLink(checkout, link)).toMatchObject({ attempt: 2 });
  });
  it("a team session Stripe expired with its plan still incomplete waits until the plan has ended", async () => {
    const checkout = await start("annual", 5, true);
    checkout.decline();
    checkout.lapse({ subscription: "incomplete", invoices: ["open"] });
    const link = await checkout.individualLink();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Builder finds it already expired and refuses: money could still come in.
      expect(await settleGuest(link)).toBe("pending");
      expect(errors.mock.calls.map(String).join()).toContain("alert=team-expired-still-payable");
    } finally {
      errors.mockRestore();
    }
    // Recorded as expired meanwhile: only a settled plan lets the link through.
    await getEggheadMysqlPool().query(
      "UPDATE egghead_NativeSignupIntent SET state = 'pay_expired', email = NULL, expiresAt = UTC_TIMESTAMP(3) WHERE identityHmac = ?",
      [checkout.identityHmac],
    );
    expect(await settleGuest(link)).toBe("pending");
    expect(await claimLink(checkout, link)).toBeNull();
    checkout.lapse({ subscription: "incomplete_expired", invoices: ["void"] });
    expect(await settleGuest(link)).toBe("proceed");
    expect(await claimLink(checkout, link)).toMatchObject({ attempt: 2 });
    expect(checkout.closes()).toBe(0);
  });
  it("a team session Stripe expired with its plan canceled goes through once every invoice is void", async () => {
    const checkout = await start("annual", 5, true);
    checkout.decline();
    checkout.lapse({ subscription: "canceled", invoices: ["void", "open"] });
    const link = await checkout.individualLink();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await settleGuest(link)).toBe("pending");
    checkout.lapse({ subscription: "canceled", invoices: ["void", "void"] });
    expect(await settleGuest(link)).toBe("proceed");
    expect(await claimLink(checkout, link)).toMatchObject({ attempt: 2 });
  });
  it("a team session recorded as expired but found paid never reaches the claim, and raises an alert", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    await getEggheadMysqlPool().query(
      "UPDATE egghead_NativeSignupIntent SET state = 'pay_expired', email = NULL, expiresAt = UTC_TIMESTAMP(3) WHERE identityHmac = ?",
      [checkout.identityHmac],
    );
    checkout.pay();
    // Audit rows that aren't a refund close of this exact attempt.
    const others = [
      [checkout.attempt.pin.id, "resume_fulfillment"],
      [checkout.attempt.intentId, "refunded_and_cancelled"],
      [randomUUID(), "refunded_and_cancelled"],
    ];
    await Promise.all(
      others.map(([attemptId, outcome]) =>
        getEggheadMysqlPool().query(
          "INSERT INTO egghead_PaymentResolution (id, attemptId, outcome, reviewer, reason, resolvedAt) VALUES (?, ?, ?, 'test', 'test', UTC_TIMESTAMP(3))",
          [randomUUID(), attemptId, outcome],
        ),
      ),
    );
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await settleGuest(link)).toBe("paid");
      // The same reference as the thanks page and the webhook's access alarm.
      expect(alertLines(errors, GUEST_TEAM_EXPIRED_PAID)).toEqual([
        `[egghead-subscriptions] alert=${GUEST_TEAM_EXPIRED_PAID} ${JSON.stringify({
          reference: checkoutSupportReference(checkout.opened.id),
        })}`,
      ]);
      expectNoSecrets(errors, checkout, linkSecrets(link));
    } finally {
      errors.mockRestore();
    }
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_expired", email: null });
  });
  it("a closed team session no card was ever tried on lets the link through", async () => {
    // The ordinary abandoned checkout: Stripe made no plan, so there is none to end.
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    await recordClose(checkout);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await settleGuest(link)).toBe("proceed");
      expect(warn).toHaveBeenCalledWith(GUEST_TEAM_ATTEMPT_SETTLED, {
        outcome: "already-closed",
        reopened: true,
      });
    } finally {
      warn.mockRestore();
    }
    expect(checkout.closes()).toBe(1);
    expect(await checkout.intentRow()).toMatchObject({ email: checkout.email });
    expect(await claimLink(checkout, link)).toMatchObject({ attempt: 2, step: { kind: "open" } });
  });
  it("two clicks at once on a closed team session with its email cleared open at most one checkout", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    await recordClose(checkout);
    const click = async () =>
      (await settleGuest(link)) === "proceed" ? claimLink(checkout, link) : null;
    const claims = await Promise.all([click(), click()]);
    const won = claims.filter((claimed) => claimed !== null);
    expect(won).toHaveLength(1);
    expect(won[0]).toMatchObject({ attempt: 2, step: { kind: "open" } });
    expect(await checkout.intentRow()).toMatchObject({
      state: "opening",
      sessionId: null,
      email: checkout.email,
    });
    expect(checkout.closes()).toBe(1);
  });
  it("after closing a declined team checkout, the real billing check lets the individual checkout open", async () => {
    // Stripe ends the declined plan as incomplete_expired with its invoice void.
    const checkout = await start("annual", 5, true);
    checkout.decline();
    const link = await checkout.individualLink();
    const result = await guestClickToStripe(link);
    expect(result).not.toEqual({ kind: "refused", reason: "billing-elsewhere" });
    expect(result).not.toEqual({ kind: "refused", reason: "checkout-pending" });
    expect(result).not.toEqual({ kind: "refused", reason: "invalid-product" });
    // Past the claim, web's billing check and builder's own checks, as far as
    // Stripe's create: this fixture models only the first order, so that create
    // is refused.
    expect(checkout.closes()).toBe(1);
    expect(checkout.creates()).toBe(2);
  });
  it("an address erased during the close never comes back, and the link opens nothing", async () => {
    const checkout = await start("annual", 5, true);
    const link = await checkout.individualLink();
    checkout.onceBuilderAnswers(() => suppress(checkout.identityHmac));
    expect(await settleGuest(link)).toBe("proceed");
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_expired", email: null });
    expect(await claimLink(checkout, link)).toBeNull();
  });
  it("the click settles before it claims, and a paid team order never reaches the claim", async () => {
    const abandoned = await start("annual", 5, true);
    const link = await abandoned.individualLink();
    const first = guestClick(abandoned, link);
    expect(await first.run()).toEqual({
      kind: "redirect",
      url: "https://checkout.stripe.com/c/pay/next",
    });
    expect(first.steps).toEqual(["claim after 1 close(s)", "open attempt 2"]);
    const paid = await start("annual", 5, true);
    paid.pay();
    const paidLink = await paid.individualLink();
    const second = guestClick(paid, paidLink);
    expect(await second.run()).toEqual({ kind: "refused", reason: "already-paid" });
    expect(second.steps).toEqual([]);
  });
  it("a fulfilled team buyer is sent to sign in, never sent another checkout link", async () => {
    const checkout = await start("annual", 5, true);
    const older = await checkout.individualLink();
    await fulfill(checkout, "paid");
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_fulfilled" });
    // A link from before the order: nothing to settle, and the claim refuses it.
    expect(await settleGuest(older)).toBe("proceed");
    expect(await claimLink(checkout, older)).toBeNull();
    // Confirming the address again issues nothing: the start sends a sign-in link.
    expect(
      await issueSignupCheckoutLink(checkout.db, {
        identityHmac: checkout.identityHmac,
        emailNormalized: checkout.email,
        now: new Date(),
      }),
    ).toEqual({ kind: "fulfilled" });
  });
});
for (const state of ["unpaid", "parked", "failed"] as const) {
  it("sends no guest welcome for " + state + " checkout", async () => {
    await fulfill(await start("annual", 5, true), state);
  });
}

/** Stripe sends the order's event again: a second signed delivery. */
async function redeliver(checkout: Checkout) {
  fixture.send.mockClear();
  return deliver(checkout, false);
}
/** The production worker, wired as Inngest runs it. This database has no
 * account lookup table, so it can't place a guest and holds the order. */
async function runProduction(event: unknown) {
  const names: string[] = [];
  const steps: Parameters<typeof runCheckoutCreation>[1] = {
    run: async (name, work, ...args) => {
      names.push(typeof name === "string" ? name : name.id);
      return JSON.parse(JSON.stringify(await work(...args)));
    },
    sendEvent: async () => {
      throw new Error("Unexpected announcement");
    },
    waitForEvent: async () => {
      throw new Error("Unexpected wait");
    },
  };
  return { result: await runCheckoutCreation(event, steps, randomUUID()), names };
}
async function verifyEmail(userId: string, verified: boolean) {
  await getEggheadMysqlPool().query(
    "UPDATE egghead_User SET emailVerified = IF(?, UTC_TIMESTAMP(3), NULL) WHERE id = ?",
    [verified, userId],
  );
}
/** What scripts/team-administrator-change.ts writes here, for a teammate who
 * already has a seat. Its own suite proves the script. */
async function makeTeamAdministrator(stripeSubscriptionId: string, from: string) {
  const pool = getEggheadMysqlPool();
  const id = checkoutSubscriptionId(stripeSubscriptionId);
  const userId = "next-" + randomUUID();
  const email = userId + "@example.invalid";
  await pool.query(
    "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
    [userId, email],
  );
  await pool.query(
    "INSERT INTO egghead_OrganizationMembership (id,organizationId,invitedById,userId,fields) SELECT ?,organizationId,?,?,JSON_OBJECT() FROM egghead_Subscription WHERE id = ?",
    ["om-" + userId, from, userId, id],
  );
  await pool.query(
    `UPDATE egghead_Subscription SET fields = JSON_ARRAY_APPEND(
       JSON_SET(fields, '$.ownerId', ?, '$.membershipState.ownerId', ?),
       '$.membershipState.assignments', JSON_OBJECT('userId', ?, 'assignedAt', ?)) WHERE id = ?`,
    [userId, userId, userId, Date.now(), id],
  );
  await pool.query(
    `UPDATE egghead_MerchantCustomer SET userId = ? WHERE id =
       (SELECT merchantCustomerId FROM egghead_MerchantSubscription WHERE identifier = ?)`,
    [userId, stripeSubscriptionId],
  );
  return { userId, email };
}
async function teamRecords(stripeSubscriptionId: string) {
  const [rows] = await getEggheadMysqlPool().query(
    `SELECT s.*, mc.userId AS payer, mc.identifier AS customer FROM egghead_Subscription s
     JOIN egghead_MerchantSubscription ms ON ms.id = s.merchantSubscriptionId
     JOIN egghead_MerchantCustomer mc ON mc.id = ms.merchantCustomerId WHERE s.id = ?`,
    [checkoutSubscriptionId(stripeSubscriptionId)],
  );
  const [row] = z.array(z.record(z.string(), z.unknown())).parse(rows);
  assert.ok(row);
  return row;
}
const alertLines = (errors: { mock: { calls: unknown[][] } }, code: string) =>
  errors.mock.calls.filter(([line]) => String(line).includes(`alert=${code} `)).map(String);

for (const guest of [true, false]) {
  const buyer = guest ? "guest" : "signed-in buyer";
  /** A real signed delivery, held by the production worker. */
  const heldOrder = async () => {
    const checkout = await start("annual", 5, guest);
    // A signed-in order is held while its owner's address isn't verified.
    if (!guest) await verifyEmail(checkout.userId, false);
    const event = await deliver(checkout, false);
    const { result, names } = await runProduction(event);
    expect(result).toEqual({
      status: "skipped",
      reason: guest ? "signup-park-rails" : "checkout-buyer-unverified",
    });
    if (!guest) await verifyEmail(checkout.userId, true);
    return { checkout, event, names };
  };

  it(`a held team payment from a ${buyer} is recorded after its alert, and a second delivery finishes it once`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { checkout, names } = await heldOrder();
    const { order, opened, attempt, email, identityHmac } = checkout;
    expect(names.indexOf("record held team order")).toBe(
      names.indexOf("record checkout access hold") + 1,
    );
    expect(alertLines(errors, "paid-checkout-without-access")).toHaveLength(1);
    expect(alertLines(errors, "team-hold-unrecorded")).toEqual([]);
    expect(await hasCheckoutReceipt("held", order.subscription.id)).toBe(true);
    expect(await checkout.intentRow()).toMatchObject({
      state: "paid_pending",
      sessionId: opened.id,
      email: null,
    });
    expect(await checkout.seatHolders()).toEqual([]);
    // Nobody is sent to pay again: no new link, no second session.
    expect(
      await issueSignupCheckoutLink(checkout.db, {
        identityHmac,
        emailNormalized: email,
        now: new Date(),
      }),
    ).toEqual({ kind: "parked" });
    if (!guest) {
      expect(await checkout.marker()).toEqual(paymentMirror(attempt.pin.id));
      expect(await checkout.click()).toBe(support);
      expect(await checkout.click(9)).toBe(support);
      expect(await checkout.marker()).toEqual(paymentMirror(attempt.pin.id));
    }
    expect(checkout.creates()).toBe(1);
    expect(await checkout.intentRow()).toMatchObject({ state: "paid_pending" });
    // The cause is fixed, and Stripe sends the event again.
    errors.mockRestore();
    fixture.send.mockClear();
    await fulfill(checkout, "paid");
    expect(await checkout.intentRow()).toMatchObject({
      state: "pay_fulfilled",
      sessionId: opened.id,
    });
    expect(await checkout.seatHolders()).toHaveLength(1);
    if (!guest) expect(await checkout.marker()).toBeNull();
  });

  it(`a ${buyer}'s held order is closed after its refund, and a late delivery gives no access`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { checkout } = await heldOrder();
    const route = guest ? "cb_new" : "existing_cb_account";
    expect(await startEmail(checkout, route)).toEqual({ kind: "payment_received" });
    await closeOrder(checkout);
    const ended = async () => {
      expect(await checkout.intentRow()).toMatchObject({ state: "pay_expired", email: null });
      expect(await checkout.seatHolders()).toEqual([]);
      if (!guest) expect(await checkout.marker()).toBeNull();
    };
    await ended();
    const { result } = await runProduction(await redeliver(checkout));
    expect(result).toMatchObject({ status: "skipped" });
    await ended();
    // Nor does fulfilment itself take it back.
    const event = await redeliver(checkout);
    const { run, owners } = worker(checkout, event);
    await expect(run()).resolves.toMatchObject({ status: "skipped" });
    expect(owners).toEqual([]);
    await ended();
    // The buyer can start over.
    expect((await startEmail(checkout, route)).kind).toBe(guest ? "continue_checkout" : "sign_in");
    const next = await checkout.reserve(3);
    expect(next.pin.id).not.toBe(checkout.attempt.pin.id);
    const started = await checkout.intentRow();
    expect(started).toMatchObject({ state: "pay_opening" });
    // The old payment gets an alert, and doesn't take the address back.
    errors.mockClear();
    const { result: late } = await runProduction(await redeliver(checkout));
    expect(late).toMatchObject({ status: "skipped" });
    const [line] = alertLines(errors, "team-hold-unrecorded");
    expect(line).toContain(checkoutSupportReference(checkout.opened.id));
    expect(line).toContain('"reason":"unmatched"');
    expect(await checkout.intentRow()).toEqual(started);
    expect(await checkout.seatHolders()).toEqual([]);
    expect((await startEmail(checkout, route)).kind).not.toBe("payment_received");
    errors.mockRestore();
  });

  if (guest)
    for (const plan of ["an individual plan", "a team plan"] as const) {
      /** After the refund close, the buyer's next order, for either plan. A
       * link issued before the close is read at the click; a new one finds
       * the refunded session already forgotten by issue. */
      const buysAgain = async (checkout: Checkout, before?: string) => {
        if (plan === "a team plan") {
          const next = await checkout.reserve(3);
          expect(next.pin.id).not.toBe(checkout.attempt.pin.id);
          expect(await checkout.intentRow()).toMatchObject({ state: "pay_opening" });
          return;
        }
        const link = before ?? (await checkout.individualLink());
        if (!before)
          expect(await checkout.intentRow()).toMatchObject({
            state: "pay_expired",
            sessionId: null,
          });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          expect(await settleGuest(link)).toBe("proceed");
          if (before)
            expect(warn).toHaveBeenCalledWith(GUEST_TEAM_ATTEMPT_SETTLED, {
              outcome: "refund-closed",
              reopened: true,
            });
          else expect(warn).not.toHaveBeenCalled();
          expect(alertLines(errors, GUEST_TEAM_EXPIRED_PAID)).toEqual([]);
          expectNoSecrets(warn, checkout, linkSecrets(link));
        } finally {
          warn.mockRestore();
          errors.mockRestore();
        }
        expect(await claimLink(checkout, link)).toMatchObject({
          attempt: 2,
          step: { kind: "open" },
        });
      };
      it(`a guest's held team order, refunded and closed by the tool, can buy ${plan}`, async () => {
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        const { checkout } = await heldOrder();
        errors.mockRestore();
        // Held: issue sends no link until the close.
        await closeOrder(checkout);
        await buysAgain(checkout);
      });
      it(`a guest whose team session expired but was paid, refunded and closed by the tool, can buy ${plan}`, async () => {
        const checkout = await start("annual", 5, true);
        // The session expired unpaid, but its invoice was paid afterwards.
        checkout.decline({ subscription: "canceled", invoices: ["paid"] });
        checkout.lapse({ subscription: "canceled", invoices: ["paid"] });
        vi.spyOn(console, "error").mockImplementation(() => {});
        const before = await checkout.individualLink();
        expect(await settleGuest(before)).toBe("paid");
        expect(await checkout.intentRow()).toMatchObject({ state: "pay_open" });
        await closeOrder(checkout);
        expect(await checkout.intentRow()).toMatchObject({ state: "pay_expired", email: null });
        // The link from before the close, which the tool leaves usable.
        await buysAgain(checkout, before);
      });
    }
  if (guest)
    it("a guest's older link settled twice after a refund close, before its claim, goes through both times", async () => {
      const checkout = await start("annual", 5, true);
      checkout.decline({ subscription: "canceled", invoices: ["paid"] });
      checkout.lapse({ subscription: "canceled", invoices: ["paid"] });
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const before = await checkout.individualLink();
        expect(await settleGuest(before)).toBe("paid");
        await closeOrder(checkout);
        errors.mockClear();
        warn.mockClear();
        // A second click, or a retry, before the first one claims the link.
        expect(await settleGuest(before)).toBe("proceed");
        expect(await settleGuest(before)).toBe("proceed");
        expect(alertLines(errors, GUEST_TEAM_EXPIRED_PAID)).toEqual([]);
        expectNoSecrets(warn, checkout, linkSecrets(before));
        expect(await claimLink(checkout, before)).toMatchObject({
          attempt: 2,
          step: { kind: "open" },
        });
      } finally {
        warn.mockRestore();
        errors.mockRestore();
      }
    });

  it(`two deliveries at once finish a ${buyer}'s held order with one seat and one announcement`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { checkout } = await heldOrder();
    errors.mockRestore();
    const event = await redeliver(checkout);
    const { run, owners } = worker(checkout, event);
    const results = await Promise.allSettled([run(), run()]);
    expect(results.map(({ status }) => status)).toContain("fulfilled");
    // Inngest retries whichever lost the announcement claim.
    await run();
    expect(owners).toHaveLength(1);
    expect(await checkout.seatHolders()).toHaveLength(1);
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_fulfilled" });
  });

  it(`a ${buyer}'s order held by one delivery and finished by another ends finished`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const checkout = await start("annual", 5, guest);
    const event = await deliver(checkout, false);
    const { run, owners } = worker(checkout, event);
    const record = () =>
      recordHeldTeamOrder(checkout.opened.id, {
        db: () => checkout.db,
        readSession: (id) => checkout.paymentsAdapter.getTeamCheckoutSession(id),
        now: () => new Date(),
      });
    const [, recorded] = await Promise.all([run(), record()]);
    expect(["held", "finished"]).toContain(recorded);
    // The slower order: a hold recorded only after access was given.
    expect(await record()).toBe("finished");
    expect(alertLines(errors, "team-hold-unrecorded")).toEqual([]);
    expect(owners).toHaveLength(1);
    expect(await checkout.seatHolders()).toHaveLength(1);
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_fulfilled" });
    if (!guest) expect(await checkout.marker()).toBeNull();
    errors.mockRestore();
  });

  it(`a ${buyer}'s order sent again after the team got a new administrator changes nothing`, async () => {
    const checkout = await start("annual", 5, guest);
    const { order, opened, db } = checkout;
    const event = await deliver(checkout, false);
    const first = worker(checkout, event);
    expect((await first.run()).status).toBe("active");
    const [owner] = first.owners;
    assert.ok(owner);
    const next = await makeTeamAdministrator(order.subscription.id, owner);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const team = () => teamRecords(order.subscription.id);
    const before = await team();
    const again = async () => {
      const { run, owners, welcomes } = worker(checkout, event);
      expect(await run()).toMatchObject({ status: "skipped" });
      expect(owners).toEqual([]);
      expect(welcomes).toEqual([]);
      expect(await team()).toEqual(before);
      // The order was finished, and a refused repeat doesn't mark it held.
      expect(
        await recordHeldTeamOrder(opened.id, {
          db: () => db,
          readSession: (id) => checkout.paymentsAdapter.getTeamCheckoutSession(id),
          now: () => new Date(),
        }),
      ).toBe("finished");
      expect(await checkout.intentRow()).toMatchObject({ state: "pay_fulfilled" });
      expect((await getOwnedTeamSubscription(next.userId))?.usedSeats).toBe(2);
      expect(await getOwnedTeamSubscription(owner)).toBeNull();
      expect(await getBillingSubscriptionForUser(owner)).toBeNull();
    };
    // Our records have moved and Stripe hasn't, then both have.
    await again();
    order.customer.email = next.email;
    if (!guest) {
      Object.assign(order.customer.metadata, { userId: next.userId });
      Object.assign(order.subscription.metadata, { userId: next.userId });
    }
    await again();
    errors.mockRestore();
  });

  it(`a ${buyer} who returns to checkout while the payment is being held gets no payment page`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const checkout = await start("annual", 5, guest);
    checkout.onceBuilderAnswers(async () => {
      if (!guest) await verifyEmail(checkout.userId, false);
      await runProduction(await deliver(checkout, false));
      if (!guest) await verifyEmail(checkout.userId, true);
    });
    await expect(checkout.click()).rejects.toThrow();
    expect(await checkout.intentRow()).toMatchObject({ state: "paid_pending" });
    // An answer Stripe gave just before the payment can't reopen it.
    expect(
      await advancePaymentAttempt(
        checkout.db,
        checkout.attempt,
        { kind: "readback", session: checkout.opened.observation },
        new Date(),
      ),
    ).toBeNull();
    // The refused click gives nothing back, and doesn't warn about it.
    expect(await releaseUnpinnedAttempt(checkout.db, checkout.attempt)).toBe("pinned");
    expect(warnings.mock.calls.filter(([line]) => line === TEAM_ATTEMPT_KEPT)).toEqual([]);
    expect(checkout.creates()).toBe(1);
    warnings.mockRestore();
    errors.mockRestore();
    fixture.send.mockClear();
    await fulfill(checkout, "paid");
    expect(await checkout.seatHolders()).toHaveLength(1);
  });

  it(`a ${buyer}'s hold that can't be recorded keeps its alert, and the next delivery records it`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const checkout = await start("annual", 5, guest);
    if (!guest) await verifyEmail(checkout.userId, false);
    const pool = getEggheadMysqlPool();
    const trigger = "fail_hold_" + randomBytes(6).toString("hex");
    await pool.query(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE ON egghead_NativeSignupIntent FOR EACH ROW BEGIN IF NEW.state='paid_pending' AND OLD.identityHmac='${checkout.identityHmac}' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='injected hold failure'; END IF; END`,
    );
    const reason = guest ? "signup-park-rails" : "checkout-buyer-unverified";
    try {
      const { result } = await runProduction(await deliver(checkout, false));
      expect(result).toEqual({ status: "skipped", reason });
    } finally {
      await pool.query(`DROP TRIGGER ${trigger}`);
    }
    expect(alertLines(errors, "paid-checkout-without-access")).toHaveLength(1);
    const [line, extra] = alertLines(errors, "team-hold-unrecorded");
    expect(extra).toBeUndefined();
    expect(line).toContain(checkoutSupportReference(checkout.opened.id));
    expect(line).toContain('"reason":"failed"');
    expect(line).not.toContain(checkout.email);
    expect(line).not.toContain(checkout.userId);
    expect(await hasCheckoutReceipt("held", checkout.order.subscription.id)).toBe(true);
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_open" });
    const { result } = await runProduction(await redeliver(checkout));
    expect(result).toEqual({ status: "skipped", reason });
    expect(await checkout.intentRow()).toMatchObject({ state: "paid_pending" });
    errors.mockRestore();
  });

  it.each(["Stripe", "the database"])(
    `a ${buyer}'s order stays open, with one alert, when %s can't be reached`,
    async (down) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const checkout = await start("annual", 5, guest);
      checkout.pay();
      const read = await checkout.paymentsAdapter.getTeamCheckoutSession(checkout.opened.id);
      const fail = () => {
        throw new Error(`No answer about ${checkout.email} (${checkout.userId})`);
      };
      const outcome = await recordHeldTeamOrder(checkout.opened.id, {
        db: down === "Stripe" ? () => checkout.db : fail,
        readSession: async () => (down === "Stripe" ? fail() : read),
        now: () => new Date(),
      });
      expect(outcome).toBe("failed");
      const [line, extra] = alertLines(errors, "team-hold-unrecorded");
      expect(extra).toBeUndefined();
      expect(line).toContain('"reason":"failed"');
      expect(line).not.toContain(checkout.email);
      expect(line).not.toContain(checkout.userId);
      expect(await checkout.intentRow()).toMatchObject({ state: "pay_open" });
      errors.mockRestore();
    },
  );

  it(`a ${buyer}'s order held twice stays held, with no seat and no failed-record alert`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { checkout } = await heldOrder();
    if (!guest) await verifyEmail(checkout.userId, false);
    const { result, names } = await runProduction(await redeliver(checkout));
    expect(result).toMatchObject({ status: "skipped" });
    expect(names).toContain("record held team order");
    expect(await checkout.intentRow()).toMatchObject({
      state: "paid_pending",
      sessionId: checkout.opened.id,
    });
    expect(await checkout.seatHolders()).toEqual([]);
    expect(alertLines(errors, "team-hold-unrecorded")).toEqual([]);
    errors.mockRestore();
  });

  it(`only a paid session on the ${buyer}'s own record counts as held`, async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // Last, because each start sets a new identity key.
    const other = await start("annual", 5, guest);
    const checkout = await start("annual", 5, guest);
    checkout.pay();
    const read = await checkout.paymentsAdapter.getTeamCheckoutSession(checkout.opened.id);
    const record = (session: unknown, id = checkout.opened.id) =>
      recordHeldTeamOrder(id, {
        db: () => checkout.db,
        readSession: async () => session,
        now: () => new Date(),
      });
    expect(await record({ ...read, payment_status: "unpaid" })).toBe("unpaid");
    expect(await record({ ...read, payment_status: "no_payment_required" })).toBe("unpaid");
    expect(await record({ ...read, status: "open" })).toBe("unpaid");
    expect(await record(read, other.opened.id)).toBe("unpaid");
    // Another session that names this buyer is not the one on their record.
    const stray = checkout.opened.id + "x";
    expect(await record({ ...read, id: stray }, stray)).toBe("unmatched");
    // Paid, but it names no buyer.
    expect(await record({ ...read, metadata: {} })).toBe("unmatched");
    expect(await record({ ...read, metadata: null })).toBe("unmatched");
    expect(alertLines(errors, "team-hold-unrecorded")).toHaveLength(7);
    expect(await checkout.intentRow()).toMatchObject({ state: "pay_open" });
    expect(await record(read)).toBe("held");
    expect(await record(read)).toBe("held");
    expect(await checkout.intentRow()).toMatchObject({ state: "paid_pending" });
    expect(await other.intentRow()).toMatchObject({ state: "pay_open" });
    errors.mockRestore();
  });
}

/** The email a start sends for this address, planned by the real dependencies.
 * Only the route is given: this database has no account lookup table. */
async function startEmail(checkout: Checkout, kind: "cb_new" | "existing_cb_account") {
  const planned = await planSignupStartEmail(
    { emailNormalized: checkout.email, plan: "annual", origin: MEMBERSHIP_ORIGIN },
    { ...runtimeSignupStartDeps(), route: async () => ({ kind }) },
  );
  assert.ok(planned);
  return planned;
}
/** Close a held order with the operator's own script, as after its refund. */
async function closeOrder({ order, opened, email }: Checkout) {
  const connection = await getEggheadMysqlPool().getConnection();
  try {
    const closed = await closeAfterRefund(connection, signupIdentityHmac, {
      email,
      metadata: order.session.metadata,
      amount: order.session.amount_total,
      sessionId: opened.id,
    });
    expect(closed).toMatchObject({ state: "closed", alreadyClosed: false });
  } finally {
    connection.release();
  }
}
/** Every link this address or account could still use. The markers of the send limits
 * are in the same table and open nothing. */
async function liveLinks(checkout: Checkout) {
  const [rows] = await getEggheadMysqlPool().query(
    "SELECT identifier FROM egghead_VerificationToken WHERE (identifier LIKE ? OR identifier LIKE ?) AND token NOT LIKE 'sent%'",
    [`%${checkout.identityHmac}%`, `%${checkout.userId}%`],
  );
  return z.array(z.object({ identifier: z.string() })).parse(rows);
}

it("a guest whose team payment has no delivery yet gets no link to pay again", async () => {
  const checkout = await start("annual", 5, true);
  // Unpaid, so they can go back to it.
  expect((await startEmail(checkout, "cb_new")).kind).toBe("continue_checkout");
  const links = await liveLinks(checkout);
  expect(links).toHaveLength(1);
  checkout.pay();
  expect(await startEmail(checkout, "cb_new")).toEqual({ kind: "payment_received" });
  expect(await liveLinks(checkout)).toEqual(links);
  expect(await checkout.intentRow()).toMatchObject({ state: "pay_open" });
});

for (const form of ["the same team form", "a team form with more seats", "the individual form"])
  it(`a link emailed before a team payment can't be used to pay again: ${form}`, async () => {
    const checkout = await start("annual", 5, true);
    const mail = await startEmail(checkout, "cb_new");
    assert.ok(mail.kind === "continue_checkout");
    const linkToken = linkCodeIn(new URL(mail.url).hash);
    assert.ok(linkToken);
    const creates = checkout.creates();
    checkout.pay();
    fixture.route.mockResolvedValue({ kind: "cb_new" });
    const { length: asked } = checkout.calls;
    if (form === "the individual form")
      expect(
        await individualClick(linkToken),
        // The click settles the link's team attempt first, finds it paid, and
        // stops before the claim: the link isn't spent and nothing is sold.
      ).toEqual({ kind: "refused", reason: "already-paid" });
    else {
      // Their paid session is found, so there is nothing to refuse.
      const refused = refusalLog();
      expect(
        await openTeamCheckout({
          buyer: { linkToken },
          quote: checkout.quoteFor(form === "the same team form" ? 5 : 9),
          requestOrigin: MEMBERSHIP_ORIGIN,
        }),
      ).toBe("/signup/thanks");
      expect(refused()).toEqual([]);
      // Everything asked of Stripe was a read, ending with that session.
      const asks = checkout.calls.slice(asked);
      expect(asks.filter((call) => !call.startsWith("GET "))).toEqual([]);
      expect(asks.at(-1)).toBe(`GET /v1/checkout/sessions/${checkout.opened.id}`);
    }
    expect(checkout.creates()).toBe(creates);
    expect(await checkout.intentRow()).toMatchObject({
      state: "pay_open",
      sessionId: checkout.opened.id,
    });
  });

it("a refunded buyer can buy again once their open order is released, and not before", async () => {
  const checkout = await start("annual", 5, true);
  checkout.pay();
  // A refund leaves the session complete and paid, and our record as it was.
  expect(await startEmail(checkout, "cb_new")).toEqual({ kind: "payment_received" });
  expect(await checkout.intentRow()).toMatchObject({ state: "pay_open" });
  await closeOrder(checkout);
  expect((await startEmail(checkout, "cb_new")).kind).toBe("continue_checkout");
  const next = await checkout.reserve(6);
  expect(next.pin.id).not.toBe(checkout.attempt.pin.id);
});

it("a guest who pays for a team, then signs up, can't pay again as an individual or a team", async () => {
  const checkout = await start("annual", 5, true);
  await checkout.signUp();
  // Nothing paid yet: they can sign in, and an individual checkout gets past
  // every buyer check, to its new Stripe customer. This fixture stops there.
  expect((await startEmail(checkout, "existing_cb_account")).kind).toBe("sign_in");
  await expect(checkout.buyIndividual()).rejects.toThrow("Membership payments are unavailable");
  expect(checkout.calls.at(-1)).toBe("POST /v1/customers");
  const links = await liveLinks(checkout);
  const creates = checkout.creates();
  checkout.pay();
  expect(await startEmail(checkout, "existing_cb_account")).toEqual({ kind: "payment_received" });
  expect(await liveLinks(checkout)).toEqual(links);
  expect(await checkout.buyIndividual()).toEqual({ status: "refused", reason: "contact-support" });
  expect(await checkout.click(9)).toBe(support);
  expect(checkout.creates()).toBe(creates);
  expect(await checkout.intentRow()).toMatchObject({ state: "pay_open" });
});

it("a signed-in buyer whose team payment is held can't pay again as an individual", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const checkout = await start("annual", 5, false);
  await verifyEmail(checkout.userId, false);
  await runProduction(await deliver(checkout, false));
  await verifyEmail(checkout.userId, true);
  expect(await checkout.intentRow()).toMatchObject({ state: "paid_pending" });
  const { length } = checkout.calls;
  expect(await checkout.buyIndividual()).toEqual({ status: "refused", reason: "contact-support" });
  // The record is enough: Stripe isn't asked.
  expect(checkout.calls).toHaveLength(length);
  expect(await startEmail(checkout, "existing_cb_account")).toEqual({ kind: "payment_received" });
  expect(await liveLinks(checkout)).toEqual([]);
  errors.mockRestore();
});

it("expands line_items only for team verification while MembershipStripePaymentAdapter.getCheckoutSession omits line_items", async () => {
  const checkout = await start("annual", 2, true);
  checkout.pay();
  const { order, paymentsAdapter, sessionExpands } = checkout;
  const provider = getMembershipStripeProvider();
  assert.ok(provider);

  const beforeTeam = sessionExpands.length;
  const expanded = await retrieveTeamCheckoutSession(provider, order.session.id);
  expect(sessionExpands.slice(beforeTeam)).toEqual([
    {
      method: "GET",
      path: `/v1/checkout/sessions/${order.session.id}`,
      expands: ["customer", "subscription", "line_items"],
    },
  ]);
  assert.ok(typeof expanded.invoice === "string");
  const invoice = await paymentsAdapter.getInvoice(expanded.invoice);
  expect(verifyTeamPurchase(order.signed, order.snapshot, { ...expanded, invoice })).toMatchObject({
    email: order.customer.email,
    currentQuantity: 2,
  });

  const beforeIndividual = sessionExpands.length;
  const withoutLineItems = await paymentsAdapter.getCheckoutSession(order.session.id);
  expect(sessionExpands.slice(beforeIndividual)).toEqual([
    {
      method: "GET",
      path: `/v1/checkout/sessions/${order.session.id}`,
      expands: ["customer", "subscription"],
    },
  ]);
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

it("keeps signed-in individual Pro checkout off line_items through runCheckoutCreation and fulfills cleanly on MySQL", async () => {
  const price = { ...proFixturePrice("annual"), livemode: true };
  const product = { ...proFixtureProduct, livemode: true };
  const key = randomBytes(32).toString("hex");
  const id = randomBytes(12).toString("hex");
  const email = `indiv-${id}@example.invalid`;
  const userId = `member-${id}`;
  const checkoutId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const periodEnd = now + 365 * 86400;
  const unitCents = proSeatCents("annual", 1);

  vi.stubEnv("EGGHEAD_PRO_PRODUCT", price.product);
  vi.stubEnv("EGGHEAD_PRO_ANNUAL_PRICE", price.id);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", key);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", MEMBERSHIP_ORIGIN);
  vi.stubEnv("SUBSCRIPTION_STRIPE_WEBHOOK_SECRET", key);

  const pool = getEggheadMysqlPool();
  await pool.query(
    "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
    [userId, email],
  );
  const { organization } = await ensurePersonalOrganization({ id: userId, email });
  const customerId = `cus_indiv_${id}`;
  await pool.query(
    "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'it-preview',?,1)",
    [`mc-indiv-${id}`, userId, customerId],
  );

  const metadata = {
    site: "egghead.io",
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    egghead_checkout_id: checkoutId,
    productId: PRO_PRODUCT,
    priceId: `${PRO_PRODUCT}-annual`,
    userId,
    organizationId: organization.id,
    bulk: "false",
  };
  const customer = {
    id: customerId,
    email,
    livemode: true,
    metadata: membershipCustomerMetadata(userId),
  };
  const subscription = {
    id: `sub_indiv_${id}`,
    customer: customerId,
    livemode: true,
    status: "active",
    created: now,
    metadata,
    items: { has_more: false, data: [{ quantity: 1, price, current_period_end: periodEnd }] },
  };
  const session = {
    ...completedSubscriptionCheckout.data.object,
    id: `cs_live_indiv_${id}`,
    livemode: true,
    status: "complete",
    mode: "subscription",
    payment_status: "paid",
    currency: "usd",
    amount_subtotal: unitCents,
    amount_total: unitCents,
    customer: customerId,
    subscription: subscription.id,
    client_reference_id: userId,
    metadata,
    created: now,
  };

  const sessionExpands: Array<{ method: string; path: string; expands: string[] }> = [];
  const http = Stripe.createFetchHttpClient(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname;
      expect(path).not.toContain("/line_items");
      const expands = [...url.searchParams.entries()]
        .filter(([name]) => name === "expand[]" || /^expand\[\d+\]$/.test(name))
        .map(([, value]) => value);
      const wantsExpand = (field: string) =>
        expands.some((value) => value === field || value.startsWith(`${field}.`));
      if (path === `/v1/checkout/sessions/${session.id}`) {
        sessionExpands.push({ method: request.method, path, expands });
        return Response.json({
          ...session,
          customer: wantsExpand("customer") ? customer : customer.id,
          subscription: wantsExpand("subscription") ? subscription : subscription.id,
          ...(wantsExpand("line_items")
            ? {
                line_items: {
                  has_more: false,
                  data: [
                    { price, quantity: 1, amount_subtotal: unitCents, amount_total: unitCents },
                  ],
                },
              }
            : {}),
        });
      }
      if (path === `/v1/customers/${customerId}`) return Response.json(customer);
      if (path === "/v1/customers" || path === "/v1/customers/search") {
        return Response.json({ data: [customer], has_more: false });
      }
      if (path === "/v1/subscriptions") {
        return Response.json({ data: [subscription], has_more: false });
      }
      if (path === `/v1/subscriptions/${subscription.id}`) return Response.json(subscription);
      if (path === `/v1/products/${product.id}`) return Response.json(product);
      throw new Error(`Unexpected Stripe request: ${request.method} ${path}`);
    },
  );
  const stripe = new Stripe("rk_live_synthetic", { httpClient: http, maxNetworkRetries: 0 });
  const paymentsAdapter = new MembershipStripePaymentAdapter({
    stripeToken: "rk_live_synthetic",
    stripeWebhookSecret: key,
  });
  paymentsAdapter.stripe = stripe;
  fixture.provider.mockReturnValue({ options: { paymentsAdapter } });
  fixture.services.mockReturnValue({
    configuration: { live: true, productId: PRO_PRODUCT },
    payments: paymentsAdapter,
  });
  fixture.subscription.mockImplementation(async (_provider: unknown, subId: string) => {
    const raw = await stripe.subscriptions.retrieve(subId);
    await assertEggheadSubscriptionTenant(raw, (resource, ref) => stripe[resource].retrieve(ref));
    return raw;
  });

  const body = JSON.stringify({
    ...completedSubscriptionCheckout,
    id: `evt_indiv_${id}`,
    created: now,
    object: "event",
    livemode: true,
    data: { object: session },
  });
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: key });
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
  const delivered = z
    .object({ data: z.object({ stripeEvent: z.unknown() }) })
    .parse(fixture.send.mock.calls[0]?.[0]).data.stripeEvent;

  const announced: unknown[] = [];
  const steps: Parameters<typeof runCheckoutCreation>[1] = {
    run: async (_name, work, ...args) => JSON.parse(JSON.stringify(await work(...args))),
    sendEvent: async (_name, payload) => {
      announced.push(payload);
      return { ids: ["fixture"] };
    },
    waitForEvent: async () => {
      throw new Error("Unexpected wait");
    },
  };
  const result = await runCheckoutCreation(delivered, steps, randomUUID());
  expect(result).toMatchObject({
    status: "active",
    seatCount: 1,
    subscriptionId: checkoutSubscriptionId(subscription.id),
  });
  expect(announced).toHaveLength(1);
  expect(
    await hasCheckoutSeat(userId, checkoutSubscriptionId(subscription.id), subscription.id),
  ).toBe(true);
  expect(sessionExpands).toEqual([
    {
      method: "GET",
      path: `/v1/checkout/sessions/${session.id}`,
      expands: ["customer", "subscription"],
    },
  ]);
});

/** A spent link whose payment page is open at Stripe, and the live wiring to read it. */
async function spentLink(plan: "annual" | "monthly", selection?: string) {
  const id = randomBytes(12).toString("hex");
  const price = { ...proFixturePrice(plan), livemode: true };
  const product = { ...proFixtureProduct, livemode: true };
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", randomBytes(32).toString("hex"));
  vi.stubEnv("EGGHEAD_PRO_PRODUCT", price.product);
  vi.stubEnv(`EGGHEAD_PRO_${plan.toUpperCase()}_PRICE`, price.id);
  const terms = selection ? resolveDiscount(selection, plan, "US", discountRows.current) : null;
  const email = `guest-repeat-${id}@example.invalid`;
  const identityHmac = await signupIdentityHmac(email);
  const db = getMembershipDatabase();
  const now = new Date();
  const link = await issueSignupCheckoutLink(db, {
    identityHmac,
    emailNormalized: email,
    now,
    ...(terms ? { quote: pinSignupQuote(terms) } : {}),
  });
  assert.equal(link.kind, "issued");
  const claimed = await claimSignupCheckoutLink(db, { linkToken: link.linkToken, now });
  assert.ok(claimed);
  const sessionId = `cs_live_repeat_${id}`;
  const sessionExpiresAt = new Date(now.getTime() + 3600_000);
  await recordSignupCheckoutSession(db, { claimed, sessionId, sessionExpiresAt, now });
  const url = `https://checkout.stripe.com/c/pay/${sessionId}`;
  const subtotal = proSeatCents(plan, 1);
  const total = terms?.total ?? subtotal;
  const session = {
    ...completedSubscriptionCheckout.data.object,
    id: sessionId,
    url,
    livemode: true,
    status: "open",
    created: Math.floor(now.getTime() / 1000),
    currency: "usd",
    subscription: null,
    payment_intent: null,
    amount_subtotal: subtotal,
    amount_total: total,
    payment_method_types: ["card"],
    total_details: { amount_discount: subtotal - total, amount_shipping: 0, amount_tax: 0 },
    client_reference_id: claimed.intentId,
    metadata: {
      signup_intent_id: claimed.intentId,
      priceId: `${PRO_PRODUCT}-${plan}`,
      stripePriceId: price.id,
      country: "US",
      ...(terms ? { egghead_discount: JSON.stringify(terms) } : {}),
    },
    expires_at: Math.floor(sessionExpiresAt.getTime() / 1000),
  };
  const answers = new Map<string, unknown>([
    [`/v1/checkout/sessions/${sessionId}`, session],
    [`/v1/prices/${price.id}`, price],
    [`/v1/products/${product.id}`, product],
  ]);
  const asked: string[] = [];
  const faults: (() => Promise<Response>)[] = [];
  const http = Stripe.createFetchHttpClient(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      asked.push(`${request.method} ${path}`);
      const fault = faults.shift();
      if (!fault) {
        assert.ok(answers.has(path), `Unexpected Stripe request: ${path}`);
        return Response.json(answers.get(path));
      }
      // Like fetch, end when Stripe's client gives up. A Request's own signal only
      // follows the client's until the Request is collected.
      return Promise.race([
        fault(),
        new Promise<never>((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
      ]);
    },
  );
  const paymentsAdapter = new MembershipStripePaymentAdapter({
    stripeToken: "rk_live_synthetic",
    stripeWebhookSecret: "synthetic",
  });
  // This client would try again by itself.
  paymentsAdapter.stripe = new Stripe("rk_live_synthetic", {
    httpClient: http,
    maxNetworkRetries: 2,
  });
  const catalogue = proCatalogue(plan, price);
  fixture.services.mockReturnValue({
    configuration: { live: true, productId: PRO_PRODUCT },
    payments: paymentsAdapter,
    db: { query: { merchantAccount: catalogue.account } },
    adapter: catalogue.reads,
  });
  fixture.product.mockResolvedValue(catalogue.product);
  const [read = "", ...order] = [...answers.keys()].map((path) => `GET ${path}`);
  return {
    click: () => guestClickToStripe(link.linkToken, plan, total),
    page: { kind: "redirect", url },
    session,
    price,
    asked,
    faults,
    /** The session's read, and the two reads that check the order. */
    read,
    order,
    sessions: paymentsAdapter.stripe.checkout.sessions,
  };
}
const OFFER_CHANGED = { kind: "refused", reason: "offer-changed" };

it("the same Continue click again reads the recorded session at Stripe and leads back to it", async () => {
  const { click, page, session, asked, faults, read, order, sessions } = await spentLink("annual");
  // Read only: that session, then the price and the product it sells.
  expect(await click()).toEqual(page);
  expect(asked).toEqual([read, ...order]);
  asked.length = 0;
  session.status = "complete";
  expect(await click()).toEqual({ kind: "refused", reason: "already-paid" });
  expect(asked).toEqual([read]);
  session.status = "open";
  // From test mode on the live site: an error, not another look.
  asked.length = 0;
  session.livemode = false;
  expect(await click()).toEqual(new Error("Invalid Stripe checkout session"));
  expect(asked).toEqual([read]);
  session.livemode = true;
  // Stripe never answers one read and refuses the next. The third look finds it.
  asked.length = 0;
  faults.push(
    () => new Promise(() => {}),
    async () => Response.json({ error: { message: "busy" } }, { status: 429 }),
  );
  const retrieve = vi.spyOn(sessions, "retrieve");
  const began = performance.now();
  expect(await click()).toEqual(page);
  // Two seconds for the silent read, and half a second before each new look.
  expect(performance.now() - began).toBeGreaterThan(2900);
  expect(performance.now() - began).toBeLessThan(6000);
  expect(asked).toEqual([read, read, read, ...order]);
  // Each look asks once, whatever the client's own setting.
  expect(retrieve.mock.calls).toEqual(
    [1, 2, 3].map(() => [session.id, {}, { timeout: 2000, maxNetworkRetries: 0 }]),
  );
}, 15_000);

it("the same Continue click again never leads to a page whose price or offer no longer holds", async () => {
  const full = await spentLink("annual");
  expect(await full.click()).toEqual(full.page);
  // The price behind the button is withdrawn: the first click's error, at once.
  full.price.active = false;
  expect(await full.click()).toEqual(
    new FixedMessageError("Subscription offer does not match current Pro pricing"),
  );
  // An ordinary discounted link posts no offer, so the session says which one it was.
  offer([coupon]);
  const discounted = await spentLink("monthly", "coupon:SAVE");
  expect(await discounted.click()).toEqual(discounted.page);
  discounted.asked.length = 0;
  offer([]);
  expect(await discounted.click()).toEqual(OFFER_CHANGED);
  // It looked for as long as the first click may need, and never asked for a price.
  expect(discounted.asked.length).toBeGreaterThan(10);
  expect(new Set(discounted.asked)).toEqual(new Set([discounted.read]));
  // Another amount is another offer. The page is there again once the old one is.
  offer([{ ...coupon, amount: { amountOffCents: 400 } }]);
  setTimeout(() => offer([coupon]), 1200);
  const began = performance.now();
  expect(await discounted.click()).toEqual(discounted.page);
  expect(performance.now() - began).toBeGreaterThan(1200);
}, 20_000);

it("the same Continue click again gives the price and the product four seconds, then looks once more", async () => {
  const { click, page, session, asked, faults, read, order } = await spentLink("annual");
  faults.push(
    async () => Response.json(session),
    () => new Promise(() => {}),
  );
  const began = performance.now();
  expect(await click()).toEqual(page);
  expect(performance.now() - began).toBeGreaterThan(4400);
  expect(performance.now() - began).toBeLessThan(7500);
  expect(asked).toEqual([read, order[0], read, ...order]);
}, 15_000);

it("the same Continue click again: a slow price and a silent product share the four seconds", async () => {
  const { click, page, session, price, asked, faults, read, order } = await spentLink("annual");
  faults.push(
    async () => Response.json(session),
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return Response.json(price);
    },
    () => new Promise(() => {}),
  );
  const began = performance.now();
  expect(await click()).toEqual(page);
  // With four seconds of its own, the product alone would take it past seven.
  expect(performance.now() - began).toBeGreaterThan(4400);
  expect(performance.now() - began).toBeLessThan(6500);
  expect(asked).toEqual([read, ...order, read, ...order]);
}, 15_000);

it("the same Continue click again ends within eight seconds when Stripe is down, with one line in the log", async () => {
  const { click, asked, faults, read } = await spentLink("annual");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    faults.push(...Array.from({ length: 40 }, () => () => new Promise<Response>(() => {})));
    const began = performance.now();
    expect(await click()).toEqual({ kind: "refused", reason: "checkout-pending" });
    expect(performance.now() - began).toBeGreaterThan(6900);
    expect(performance.now() - began).toBeLessThan(9000);
    expect(asked.every((each) => each === read)).toBe(true);
    expect(warn.mock.calls).toEqual([
      [
        '[egghead-subscriptions] warning=signup-repeat-unread {"type":"StripeConnectionError","code":null}',
      ],
    ]);
  } finally {
    warn.mockRestore();
  }
}, 20_000);

it("keeps guest individual checkout off line_items through MembershipStripePaymentAdapter and fulfills cleanly on MySQL", async () => {
  const price = { ...proFixturePrice("annual"), livemode: true };
  const key = randomBytes(32).toString("hex");
  const id = randomBytes(12).toString("hex");
  const email = `guest-indiv-${id}@example.invalid`;
  const nowDate = new Date();
  const now = Math.floor(nowDate.getTime() / 1000);
  const periodEnd = now + 365 * 86400;
  const unitCents = proSeatCents("annual", 1);

  vi.stubEnv("EGGHEAD_PRO_PRODUCT", price.product);
  vi.stubEnv("EGGHEAD_PRO_ANNUAL_PRICE", price.id);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", key);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", MEMBERSHIP_ORIGIN);

  const db = getMembershipDatabase();
  const identityHmac = await signupIdentityHmac(email);
  const issued = await issueSignupCheckoutLink(db, {
    identityHmac,
    emailNormalized: email,
    now: nowDate,
  });
  assert.equal(issued.kind, "issued");
  const claimed = await claimSignupCheckoutLink(db, {
    linkToken: issued.linkToken,
    now: nowDate,
  });
  assert.ok(claimed);
  const sessionId = `cs_live_guest_${id}`;
  await recordSignupCheckoutSession(db, {
    claimed,
    sessionId,
    sessionExpiresAt: new Date(nowDate.getTime() + 3600_000),
    now: nowDate,
  });

  const customerId = `cus_guest_${id}`;
  const subscriptionId = `sub_guest_${id}`;
  const body = hostedSignupCheckout({
    signupIntentId: claimed.intentId,
    productId: PRO_PRODUCT,
    priceId: `${PRO_PRODUCT}-annual`,
    country: "US",
    stripePriceId: price.id,
    customerId,
    origin: MEMBERSHIP_ORIGIN,
  });
  const customer = {
    id: customerId,
    email,
    livemode: true,
    metadata: signupGuestCustomerMetadata(claimed.intentId),
  };
  const subscription = {
    id: subscriptionId,
    customer: customerId,
    livemode: true,
    status: "active",
    created: now,
    metadata: body.metadata,
    items: { has_more: false, data: [{ quantity: 1, price, current_period_end: periodEnd }] },
  };
  const session = {
    ...completedSubscriptionCheckout.data.object,
    id: sessionId,
    livemode: true,
    status: "complete",
    mode: "subscription",
    payment_status: "paid",
    currency: "usd",
    amount_subtotal: unitCents,
    amount_total: unitCents,
    payment_method_types: ["card"],
    client_reference_id: claimed.intentId,
    metadata: body.metadata,
    customer: customerId,
    subscription: subscriptionId,
    created: now,
  };

  const sessionExpands: Array<{ method: string; path: string; expands: string[] }> = [];
  const http = Stripe.createFetchHttpClient(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      expect(url.pathname).not.toContain("/line_items");
      const expands = [...url.searchParams.entries()]
        .filter(([name]) => name === "expand[]" || /^expand\[\d+\]$/.test(name))
        .map(([, value]) => value);
      const wantsExpand = (field: string) =>
        expands.some((value) => value === field || value.startsWith(`${field}.`));
      if (url.pathname === `/v1/checkout/sessions/${sessionId}`) {
        sessionExpands.push({ method: request.method, path: url.pathname, expands });
        return Response.json({
          ...session,
          customer: wantsExpand("customer") ? customer : customer.id,
          subscription: wantsExpand("subscription") ? subscription : subscription.id,
        });
      }
      throw new Error(`Unexpected Stripe request: ${request.method} ${url.pathname}`);
    },
  );
  const paymentsAdapter = new MembershipStripePaymentAdapter({
    stripeToken: "rk_live_synthetic",
    stripeWebhookSecret: key,
  });
  paymentsAdapter.stripe = new Stripe("rk_live_synthetic", {
    httpClient: http,
    maxNetworkRetries: 0,
  });

  const expanded = await paymentsAdapter.getCheckoutSession(sessionId);
  expect("line_items" in expanded).toBe(false);
  expect(sessionExpands).toEqual([
    {
      method: "GET",
      path: `/v1/checkout/sessions/${sessionId}`,
      expands: ["customer", "subscription"],
    },
  ]);

  const snapshot = {
    stripeSubscriptionId: subscriptionId,
    stripeCustomerId: customerId,
    status: "active" as const,
    initialKind: "individual" as const,
    seats: 1,
    seatsReported: true,
    currentPeriodEnd: periodEnd,
    event: {
      id: `evt_guest_${id}`,
      kind: "checkout" as const,
      createdAt: now,
      observedAt: Date.now(),
    },
  };
  const rows = await fulfillNativeSignupCheckout(
    {
      id: sessionId,
      customer: customerId,
      subscription: subscriptionId,
      livemode: true,
    },
    snapshot,
    expanded,
    {
      db,
      live: true,
      env: process.env,
      now: () => nowDate,
      newUserId: () => randomUUID(),
      identityHmac: signupIdentityHmac,
      isSuppressed: async () => false,
      existingUserHasMembership: async () => false,
      billingOverlap: async () => false,
      routeReaders: {
        cbUserExists: async () => false,
        isFormerAddress: async () => false,
        isSuppressed: async () => false,
        isLifted: async () => false,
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
  const store = createSubscriptionStore(db, Date.now, async () => true);
  const reconciled = await store.reconcile(snapshot, {
    owner: "cb",
    stripeCustomerId: customerId,
  });
  expect(reconciled).toMatchObject({
    status: "applied",
    subscriptionId: rows.subscriptionId,
    assignedSeats: 1,
  });
  expect(await hasCheckoutSeat(rows.userId, rows.subscriptionId, subscriptionId)).toBe(true);
});

// A discounted link sent while this guest's team checkout was still open never
// stored its offer: the team attempt held the row. The page shows the current
// offer, and the click checks it, closes the team checkout and emails a new link.
const regional = {
  selection: "ppp",
  interval: "monthly",
  amount: { percentOff: 45 },
  coupon: "regional",
  duration: { kind: "forever" },
  expiresAt: null,
};
const coupon = {
  selection: "coupon:SAVE",
  interval: "monthly",
  amount: { amountOffCents: 500 },
  coupon: "save",
  duration: { kind: "once" },
  expiresAt: null,
};
function offer(rows: readonly unknown[]) {
  discountRows.current = rows;
  vi.stubEnv("EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED", "1");
  vi.stubEnv(NATIVE_SIGNUP_FLAG_ENV, "1");
}
/** The start's link, made while the team attempt holds the row. */
async function quotedLink(checkout: Checkout, selection: string, country: string) {
  const terms = resolveDiscount(selection, "monthly", country, discountRows.current);
  assert.ok(terms);
  const quote = pinSignupQuote(terms);
  const link = await issueSignupCheckoutLink(checkout.db, {
    identityHmac: checkout.identityHmac,
    emailNormalized: checkout.email,
    now: new Date(),
    quote,
  });
  assert.equal(link.kind, "issued");
  const token = link.kind === "issued" ? link.linkToken : "";
  // The offer was never stored, so the page can't review it.
  expect(await reviewSignupQuote(checkout.db, token, new Date())).toBeNull();
  return { token, quote, terms };
}
/** The click as the route runs it, with the page's fields for `terms`. Only
 * the route and the mail delivery are fakes. */
async function lostClick(
  link: { readonly token: string; readonly terms: { readonly total: number } },
  shown: { readonly selection: string; readonly key: string },
  country: string,
  send: (url: string) => Promise<{ readonly status: string }>,
  /** Runs once this click has seen that the link lost its offer. */
  seen: () => Promise<void> = async () => {},
) {
  const form = new FormData();
  form.set("plan", "monthly");
  form.set("discountSelection", shown.selection);
  form.set("discountKey", shown.key);
  form.set("quotedCents", String(link.terms.total));
  const live = runtimeSignupCheckoutDeps(MEMBERSHIP_ORIGIN);
  const deps: SignupCheckoutDeps = {
    ...live,
    lostOffer: async (...input) => {
      const lost = await live.lostOffer(...input);
      await seen();
      return lost;
    },
    route: async () => ({ kind: "cb_new" }),
    reissue: (input) =>
      sendSignupStartNow(
        { ...input, origin: MEMBERSHIP_ORIGIN },
        { ...runtimeSignupStartDeps(), route: async () => ({ kind: "cb_new" }) },
        async (planned) => send("url" in planned ? planned.url : ""),
      ),
  };
  return continueSignupCheckout(
    {
      linkToken: link.token,
      offer: () =>
        startSignupQuote(form, "monthly", new Headers({ "x-vercel-ip-country": country })),
      selection: {
        priceId: PRO_PRODUCT + "-monthly",
        quotedCents: String(link.terms.total),
        plan: "monthly",
        origin: MEMBERSHIP_ORIGIN,
        country,
      },
    },
    deps,
  );
}
const newLink = (url: string) => linkCodeIn(new URL(url).hash) ?? "";
const shownFor = (link: {
  readonly quote: { readonly selection: string; readonly key: string };
}) => ({
  selection: link.quote.selection,
  key: link.quote.key,
});

describe("a signed-out buyer's discounted link sent while their team checkout was open", () => {
  for (const [name, rows, selection, country] of [
    ["a regional price", [regional], "ppp", "SK"],
    ["a coupon", [coupon], "coupon:SAVE", "US"],
  ] as const)
    it(`${name}: the click closes the team checkout and emails one new link that keeps the offer`, async () => {
      offer(rows);
      const checkout = await start("annual", 5, true);
      const link = await quotedLink(checkout, selection, country);
      // The page's read changes nothing, here or in Stripe.
      const before = { row: await checkout.intentRow(), calls: checkout.calls.length };
      expect(await quotedLinkLostOffer(checkout.db, link.token, new Date())).toBe(true);
      expect({ row: await checkout.intentRow(), calls: checkout.calls.length }).toEqual(before);
      const sent: string[] = [];
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(
        await lostClick(link, shownFor(link), country, async (url) => {
          sent.push(url);
          return { status: "sent" };
        }),
      ).toEqual({ kind: "check_email" });
      expect(checkout.closes()).toBe(1);
      expect(sent).toHaveLength(1);
      // The new link holds the offer the buyer saw, and works; the old one is spent.
      const [url] = sent;
      assert.ok(url);
      expect(await reviewSignupQuote(checkout.db, newLink(url), new Date())).toEqual(link.quote);
      expect(await claimLink(checkout, link.token)).toBeNull();
      expect(await claimLink(checkout, newLink(url))).toMatchObject({ quote: link.quote });
    });

  it("a coupon withdrawn between the page and the click: offer-changed, and the team checkout is left alone", async () => {
    offer([coupon]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "coupon:SAVE", "US");
    offer([]);
    const sent: string[] = [];
    expect(
      await lostClick(link, shownFor(link), "US", async (url) => {
        sent.push(url);
        return { status: "sent" };
      }),
    ).toEqual({ kind: "refused", reason: "offer-changed" });
    expect(checkout.closes()).toBe(0);
    expect(sent).toEqual([]);
    expect((await checkout.intentRow())?.state).toBe("pay_open");
    // Nothing spent: the link still finds its lost offer.
    expect(await quotedLinkLostOffer(checkout.db, link.token, new Date())).toBe(true);
  });

  it("a coupon that expired between the page and the click: offer-changed, nothing closed", async () => {
    offer([coupon]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "coupon:SAVE", "US");
    offer([{ ...coupon, expiresAt: 1 }]);
    expect(await lostClick(link, shownFor(link), "US", async () => ({ status: "sent" }))).toEqual({
      kind: "refused",
      reason: "offer-changed",
    });
    expect(checkout.closes()).toBe(0);
  });

  it("two clicks at once send one email", async () => {
    offer([regional]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "ppp", "SK");
    const sent: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const record = async (url: string) => {
      sent.push(url);
      return { status: "sent" };
    };
    // Neither goes on before both have looked. Started together, one can still finish
    // before the other looks. That one comes later and finds a used link: the next test.
    const waiting: Array<() => void> = [];
    const together = () =>
      new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length >= 2) for (const go of waiting) go();
      });
    const results = await Promise.all([
      lostClick(link, shownFor(link), "SK", record, together),
      lostClick(link, shownFor(link), "SK", record, together),
    ]);
    expect(results.filter((result) => result.kind === "check_email")).toHaveLength(1);
    expect(results.filter((result) => result.kind !== "check_email")).toEqual([
      { kind: "refused", reason: "checkout-pending" },
    ]);
    expect(sent).toHaveLength(1);
  });

  it("a second click after the first has sent the email finds a used link, and sends nothing", async () => {
    offer([regional]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "ppp", "SK");
    const sent: string[] = [];
    const record = async (url: string) => {
      sent.push(url);
      return { status: "sent" };
    };
    expect(await lostClick(link, shownFor(link), "SK", record)).toEqual({ kind: "check_email" });
    expect(await lostClick(link, shownFor(link), "SK", record)).toEqual({ kind: "link_invalid" });
    expect(sent).toHaveLength(1);
  });

  it("once the team checkout is closed, only one of two clicks at once may spend the link", async () => {
    offer([regional]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "ppp", "SK");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await settleGuest(link.token)).toBe("proceed");
    const taken = await Promise.all([
      takeLinkForReissue(checkout.db, { linkToken: link.token, now: new Date() }),
      takeLinkForReissue(checkout.db, { linkToken: link.token, now: new Date() }),
    ]);
    expect(taken.filter((email) => email === checkout.email)).toHaveLength(1);
    expect(taken.filter((email) => email === null)).toHaveLength(1);
    // Spent: a later click finds nothing to take.
    expect(
      await takeLinkForReissue(checkout.db, { linkToken: link.token, now: new Date() }),
    ).toBeNull();
  });
  it("a link whose address can't be restored answers checkout-retry, not a wait that never ends", async () => {
    offer([regional]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "ppp", "SK");
    // Stripe expired the team session; the webhook recorded it and cleared the
    // address, and the team customer is gone, so nothing can give it back.
    checkout.lapse();
    checkout.deleteCustomer();
    await getEggheadMysqlPool().query(
      "UPDATE egghead_NativeSignupIntent SET state = 'pay_expired', email = NULL, expiresAt = UTC_TIMESTAMP(3) WHERE identityHmac = ?",
      [checkout.identityHmac],
    );
    const sent: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const click = () =>
      lostClick(link, shownFor(link), "SK", async (url) => {
        sent.push(url);
        return { status: "sent" };
      });
    expect(await click()).toEqual({ kind: "refused", reason: "checkout-retry" });
    // Every later click says the same: the link still has its lost offer.
    expect(await click()).toEqual({ kind: "refused", reason: "checkout-retry" });
    expect(sent).toEqual([]);
    expect(await quotedLinkLostOffer(checkout.db, link.token, new Date())).toBe(true);
    // A new start from pricing asks for the address again, and its link works.
    const again = await issueSignupCheckoutLink(checkout.db, {
      identityHmac: checkout.identityHmac,
      emailNormalized: checkout.email,
      now: new Date(),
      quote: link.quote,
    });
    assert.equal(again.kind, "issued");
    const token = again.kind === "issued" ? again.linkToken : "";
    expect(await reviewSignupQuote(checkout.db, token, new Date())).toEqual(link.quote);
  });
  for (const [name, rows, selection, country] of [
    ["a regional price", [regional], "ppp", "SK"],
    ["a coupon", [coupon], "coupon:SAVE", "US"],
  ] as const)
    it(`${name}: the emailed link's own query shows the page the offer the click needs`, async () => {
      offer(rows);
      const checkout = await start("annual", 5, true);
      const link = await quotedLink(checkout, selection, country);
      const sent: string[] = [];
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(
        await lostClick(link, shownFor(link), country, async (url) => {
          sent.push(url);
          return { status: "sent" };
        }),
      ).toEqual({ kind: "check_email" });
      const [url] = sent;
      assert.ok(url);
      // The page reads the discount from the link's query, never from the token.
      const query = Object.fromEntries(new URL(url).searchParams);
      const shown = displayDiscount(query, "monthly", country, discountRows.current);
      assert.ok(shown && shown !== "unavailable");
      expect({ selection: shown.selection, key: shown.key }).toEqual(shownFor(link));
    });
  it("a team session paid by the click answers already-paid and sends nothing", async () => {
    offer([regional]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "ppp", "SK");
    checkout.pay();
    const sent: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      await lostClick(link, shownFor(link), "SK", async (url) => {
        sent.push(url);
        return { status: "sent" };
      }),
    ).toEqual({ kind: "refused", reason: "already-paid" });
    expect(sent).toEqual([]);
    expect(checkout.closes()).toBe(0);
  });

  it("a new link that couldn't be sent: try again, and a new start from pricing keeps the offer", async () => {
    offer([regional]);
    const checkout = await start("annual", 5, true);
    const link = await quotedLink(checkout, "ppp", "SK");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      await lostClick(link, shownFor(link), "SK", async () => {
        throw new Error("Postmark is unavailable");
      }),
    ).toEqual({ kind: "refused", reason: "checkout-retry" });
    // The team checkout is closed: the row is an ordinary closed team attempt.
    expect(checkout.closes()).toBe(1);
    expect((await checkout.intentRow())?.state).toBe("pay_expired");
    const again = await issueSignupCheckoutLink(checkout.db, {
      identityHmac: checkout.identityHmac,
      emailNormalized: checkout.email,
      now: new Date(),
      quote: link.quote,
    });
    assert.equal(again.kind, "issued");
    const token = again.kind === "issued" ? again.linkToken : "";
    expect(await reviewSignupQuote(checkout.db, token, new Date())).toEqual(link.quote);
    expect(await quotedLinkLostOffer(checkout.db, token, new Date())).toBe(false);
  });
});

/** The `name[key]=value` pairs of one Stripe form field. */
function tagsOf(form: URLSearchParams, name: string) {
  return Object.fromEntries(
    [...form].flatMap(([field, value]) =>
      field.startsWith(`${name}[`) ? [[field.slice(name.length + 1, -1), value]] : [],
    ),
  );
}

const stripeList = (data: unknown[]) => Response.json({ object: "list", data, has_more: false });

// Someone whose plan here has ended buys again on the customer they already have
// (CHECKOUT.md). Stripe and the builder's network hop are fakes; delivery, the
// billing check, the rows and the builder's own rules are the real ones.
async function returningBuyer(signedOut: boolean) {
  const price = { ...proFixturePrice("annual"), livemode: true };
  const product = { ...proFixtureProduct, livemode: true };
  const key = randomBytes(32).toString("hex");
  const id = randomBytes(12).toString("hex");
  const email = `again-${id}@example.invalid`;
  const customerId = `cus_again${id}`;
  const db = getMembershipDatabase();
  const pool = getEggheadMysqlPool();
  const openedAt = new Date();
  const now = Math.floor(openedAt.getTime() / 1000);
  const env: Record<string, string> = {
    EGGHEAD_PRO_PRODUCT: price.product,
    EGGHEAD_PRO_ANNUAL_PRICE: price.id,
    SUBSCRIPTION_BUILDER_HMAC_KEY: key,
    EGGHEAD_MEMBERSHIP_ADAPTER: "1",
    EGGHEAD_MEMBERSHIP_SALES: "1",
    EGGHEAD_TEAM_CHECKOUT_ENABLED: "1",
    EGGHEAD_TEAM_WRITES_ENABLED: "1",
    SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: portalProfile.id,
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", key);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", MEMBERSHIP_ORIGIN);
  vi.stubEnv("EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED", "1");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", key);

  type Plan = {
    id: string;
    status: string;
    ended_at: number | null;
    metadata: Record<string, string>;
  };
  const plans: Plan[] = [];
  const stripeState = {
    invoices: [] as string[],
    balance: 0,
    disputed: false,
    /** The one path Stripe refuses to show. */
    unread: "",
    /** Closing a page goes wrong: Stripe refuses, or it closes and the answer gets
     * lost on the way to builder or to web. Or they pay just before it arrives. */
    closing: "" as "" | "refused" | "lost to builder" | "lost to web" | "paid first",
    /** Stripe has no such customer: from the start, or only by the time their plans
     * are listed. */
    missing: "" as "" | "always" | "later",
    /** The customer was deleted at Stripe. */
    deleted: false,
    /** A plan that Stripe's list doesn't show yet. */
    unlisted: "",
    /** How often their plans were listed. */
    listed: 0,
    /** The next page opens, but its answer never arrives. The `earlier` release asked
     * for it without the plan in the way back. */
    loseAnswer: "" as "" | "today" | "earlier",
    /** Called as each request for a page arrives. */
    arrived: () => {},
    /** Stripe opens no page until this is over, so another click can arrive meanwhile. */
    held: Promise.resolve(),
  };
  /** Every order builder opened on Stripe's page: its key, and what it asked for. */
  const opened: Array<{ key: string; form: URLSearchParams }> = [];
  /** The pages whose address left Stripe. Nobody can pay on any other. */
  const handedOut = new Set<string>();
  /** The keys of requests Stripe is still working on. */
  const running = new Set<string>();
  let customerMetadata: Record<string, string> = {};
  const asStripe = (plan: Plan) => ({
    ...plan,
    customer: customerId,
    livemode: true,
    created: now,
    cancel_at_period_end: false,
    items: {
      has_more: false,
      data: [{ quantity: 1, price, current_period_end: now + 365 * 86400 }],
    },
  });
  const customer = () =>
    stripeState.deleted
      ? { id: customerId, object: "customer", deleted: true }
      : {
          id: customerId,
          object: "customer",
          email,
          livemode: true,
          balance: stripeState.balance,
          metadata: customerMetadata,
        };
  const sessions = new Map<string, Record<string, unknown>>();
  /** Stripe opens one page per key. */
  function open(orderKey: string, form: URLSearchParams) {
    const repeated = opened.findIndex((row) => row.key === orderKey);
    const at = repeated === -1 ? opened.push({ key: orderKey, form }) - 1 : repeated;
    const sessionId = `cs_live_again${at}${id}`;
    const existing = sessions.get(sessionId);
    if (existing) return existing;
    const cents = proSeatCents("annual", 1);
    const session = {
      ...completedSubscriptionCheckout.data.object,
      id: sessionId,
      object: "checkout.session",
      livemode: true,
      status: "open",
      mode: "subscription",
      payment_status: "unpaid",
      payment_intent: null,
      currency: "usd",
      amount_subtotal: cents,
      amount_total: cents,
      customer: form.get("customer"),
      subscription: null,
      invoice: null,
      client_reference_id: form.get("client_reference_id"),
      metadata: tagsOf(form, "metadata"),
      line_items: { object: "list", has_more: false, data: [{ quantity: 1, price }] },
      expires_at: Number(form.get("expires_at")),
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
    };
    sessions.set(sessionId, session);
    return session;
  }
  async function create(request: Request) {
    const orderKey = request.headers.get("idempotency-key") ?? "";
    const form = new URLSearchParams(await request.text());
    stripeState.arrived();
    if (running.has(orderKey))
      return Response.json(
        { error: { type: "invalid_request_error", code: "idempotency_key_in_use" } },
        { status: 409 },
      );
    running.add(orderKey);
    try {
      await stripeState.held;
      const lost = stripeState.loseAnswer;
      if (lost) {
        stripeState.loseAnswer = "";
        if (lost === "earlier")
          form.set("cancel_url", (form.get("cancel_url") ?? "").replace("&plan=annual", ""));
        open(orderKey, form);
        throw new TypeError("synthetic lost answer");
      }
      // Stripe answers a known key only for exactly the same request.
      const known = opened.find((row) => row.key === orderKey);
      if (known && known.form.toString() !== form.toString())
        return Response.json({ error: { type: "idempotency_error" } }, { status: 400 });
      const payable = [...sessions.values()].filter(
        (row) => row["status"] === "open" && handedOut.has(String(row["id"])),
      );
      const session = open(orderKey, form);
      // Never two pages at once that somebody could pay on.
      expect(payable.filter((row) => row !== session)).toEqual([]);
      handedOut.add(String(session["id"]));
      return Response.json(session);
    } finally {
      running.delete(orderKey);
    }
  }
  const portalAsked: string[] = [];
  const http = Stripe.createFetchHttpClient(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname.replace("/v1/", "");
      const [last = ""] = path.split("/").toReversed();
      if (
        stripeState.missing &&
        ((path === `customers/${customerId}` && stripeState.missing === "always") ||
          url.searchParams.get("customer") === customerId)
      )
        return Response.json(
          { error: { type: "invalid_request_error", code: "resource_missing" } },
          { status: 404 },
        );
      if (path === stripeState.unread)
        return Response.json({ error: { type: "invalid_request_error" } }, { status: 403 });
      if (path === "checkout/sessions" && request.method === "POST") return create(request);
      if (path.startsWith("checkout/sessions/")) {
        const session = sessions.get(path.split("/")[2] ?? "");
        assert.ok(session);
        if (last === "expire") {
          if (stripeState.closing === "refused")
            return Response.json({ error: { type: "api_error" } }, { status: 500 });
          if (stripeState.closing === "paid first")
            Object.assign(session, { status: "complete", payment_status: "paid", url: null });
          if (session["status"] !== "open")
            return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
          Object.assign(session, { status: "expired", url: null });
          if (stripeState.closing === "lost to builder")
            throw new TypeError("synthetic lost answer");
        }
        return Response.json(
          // Stripe names a customer by id unless it is asked for the whole record.
          [...url.searchParams].some(
            ([name, value]) => name.startsWith("expand") && value === "customer",
          )
            ? { ...session, customer: customer() }
            : session,
        );
      }
      if (path === `prices/${price.id}`) return Response.json(price);
      if (path === "customers" && request.method === "POST")
        throw new Error("A returning buyer keeps the customer they have");
      // Stripe leaves a deleted customer out of its lists.
      if (path === "customers" || path === "customers/search")
        return stripeList(stripeState.deleted ? [] : [customer()]);
      if (path === `customers/${customerId}`) return Response.json(customer());
      if (path === "subscriptions") {
        expect(url.searchParams.get("customer")).toBe(customerId);
        const status = url.searchParams.get("status");
        stripeState.listed += 1;
        const shown = plans
          .filter(({ id: planId }) => planId !== stripeState.unlisted)
          .filter((plan) =>
            status ? status === "all" || plan.status === status : plan.status !== "canceled",
          );
        return stripeList(shown.map(asStripe));
      }
      if (path.startsWith("subscriptions/")) {
        const plan = plans.find((row) => row.id === last);
        assert.ok(plan);
        return Response.json(asStripe(plan));
      }
      if (path === `products/${product.id}`) return Response.json(product);
      if (path === "invoices") {
        expect(url.searchParams.get("customer")).toBe(customerId);
        return stripeList(
          stripeState.invoices
            .filter((status) => status === url.searchParams.get("status"))
            .map((status) => ({ id: "in_synthetic", status })),
        );
      }
      if (path === "charges") {
        expect(url.searchParams.get("customer")).toBe(customerId);
        return stripeList([{ id: "ch_synthetic", disputed: stripeState.disputed }]);
      }
      if (path.startsWith("billing_portal/configurations/")) return Response.json(portalProfile);
      if (path === "billing_portal/sessions") {
        const form = new URLSearchParams(await request.text());
        portalAsked.push(form.get("customer") ?? "");
        return Response.json({
          url: "https://billing.stripe.com/p/session/synthetic",
          customer: customerId,
          livemode: true,
          configuration: portalProfile.id,
          flow: null,
        });
      }
      throw new Error(`Unexpected Stripe request: ${request.method} ${path}`);
    },
  );
  const paymentsAdapter = new MembershipStripePaymentAdapter({
    stripeToken: "rk_live_synthetic",
    stripeWebhookSecret: key,
  });
  const stripe = new Stripe("rk_live_synthetic", { httpClient: http, maxNetworkRetries: 0 });
  paymentsAdapter.stripe = stripe;
  fixture.provider.mockReturnValue({ options: { paymentsAdapter } });
  sellOnly(paymentsAdapter, price, "annual");
  fixture.route.mockResolvedValue({ kind: "existing_cb_account" });
  fixture.subscription.mockImplementation(async (_provider: unknown, subId: string) =>
    stripe.subscriptions.retrieve(subId),
  );
  const toBuilder: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const asked: unknown = await new Request(url, init).json();
    toBuilder.push(asked);
    const answer = await handleMembershipRequest(
      new Request(url, init),
      MEMBER_PATH,
      async () => stripe,
      {
        ...env,
        VERCEL_ENV: "production",
        VERCEL_PROJECT_ID: "prj_OtARiXifs2peRMefbLqjN0PxguRg",
        STRIPE_SECRET_TOKEN: "sk_live_synthetic",
      },
    );
    if (
      stripeState.closing === "lost to web" &&
      z.object({ action: z.literal("expire") }).safeParse(asked).success
    )
      throw new TypeError("synthetic lost answer");
    return answer;
  });

  type PaidOrder = { metadata: Record<string, string>; reference: string };
  /** Stripe takes the payment for one order. */
  function charge(paid: PaidOrder, sub: string) {
    if (!plans.some((row) => row.id === sub))
      plans.push({ id: sub, status: "active", ended_at: null, metadata: paid.metadata });
    const plan = plans.find((row) => row.id === sub);
    assert.ok(plan);
    const cents = proSeatCents("annual", 1);
    const session = {
      ...completedSubscriptionCheckout.data.object,
      id: `cs_live_${sub}`,
      livemode: true,
      status: "complete",
      mode: "subscription",
      payment_status: "paid",
      currency: "usd",
      amount_subtotal: cents,
      amount_total: cents,
      payment_method_types: ["card"],
      customer: customerId,
      subscription: sub,
      client_reference_id: paid.reference,
      metadata: paid.metadata,
      created: now,
    };
    sessions.set(session.id, { ...session, customer: customer(), subscription: asStripe(plan) });
    return { session, plan };
  }
  let delivered: unknown;
  /** Web's delivery runs on a paid order. */
  async function pay(paid: PaidOrder, sub: string) {
    const { session } = charge(paid, sub);
    const event = {
      ...completedSubscriptionCheckout,
      id: `evt_${sub}`,
      created: now,
      object: "event",
      livemode: true,
      data: { object: session },
    };
    delivered = event;
    return runCheckoutCreation(
      event,
      {
        run: async (_name, work, ...args) => JSON.parse(JSON.stringify(await work(...args))),
        sendEvent: async () => ({ ids: ["fixture"] }),
        waitForEvent: async () => {
          throw new Error("Unexpected wait");
        },
      },
      randomUUID(),
    );
  }

  const first = `sub_first${id}`;
  let userId = `member-${id}`;
  if (signedOut) {
    const issued = await issueSignupCheckoutLink(db, {
      identityHmac: await signupIdentityHmac(email),
      emailNormalized: email,
      now: openedAt,
    });
    assert.equal(issued.kind, "issued");
    const claimed = await claimSignupCheckoutLink(db, {
      linkToken: issued.linkToken,
      now: openedAt,
    });
    assert.ok(claimed);
    await recordSignupCheckoutSession(db, {
      claimed,
      sessionId: `cs_live_${first}`,
      sessionExpiresAt: new Date(openedAt.getTime() + 3600_000),
      now: openedAt,
    });
    customerMetadata = signupGuestCustomerMetadata(claimed.intentId);
    const { metadata } = hostedSignupCheckout({
      signupIntentId: claimed.intentId,
      productId: PRO_PRODUCT,
      priceId: `${PRO_PRODUCT}-annual`,
      country: "US",
      stripePriceId: price.id,
      customerId,
      origin: MEMBERSHIP_ORIGIN,
    });
    // The signup's own delivery, which makes the account. Its old-site index has no
    // rows here, so routing is answered for it.
    const { session, plan } = charge({ metadata, reference: claimed.intentId }, first);
    const snapshot = normalizeStripeBillingSnapshot(asStripe(plan), {
      id: `evt_${first}`,
      kind: "checkout",
      createdAt: now,
      observedAt: Date.now(),
    });
    const made = await fulfillNativeSignupCheckout(
      { id: session.id, customer: customerId, subscription: first, livemode: true },
      snapshot,
      await paymentsAdapter.getCheckoutSession(session.id),
      {
        db,
        live: true,
        env: process.env,
        now: () => openedAt,
        newUserId: () => randomUUID(),
        identityHmac: signupIdentityHmac,
        isSuppressed: async () => false,
        existingUserHasMembership: async () => false,
        billingOverlap: async () => false,
        routeReaders: {
          cbUserExists: async () => false,
          isFormerAddress: async () => false,
          isSuppressed: async () => false,
          isLifted: async () => false,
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
    await createSubscriptionStore(db, Date.now, async () => true).reconcile(snapshot, {
      owner: "cb",
      stripeCustomerId: customerId,
    });
    userId = made.userId;
    // Their sign-in link confirms the address, as Auth.js records it.
    await pool.query("UPDATE egghead_User SET emailVerified=UTC_TIMESTAMP(3) WHERE id=?", [userId]);
  } else {
    await pool.query(
      "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
      [userId, email],
    );
    await pool.query(
      "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,status) VALUES (?,?,'it-preview',?,1)",
      [`mc-${id}`, userId, customerId],
    );
    customerMetadata = membershipCustomerMetadata(userId);
  }
  /** What a signed-in checkout stamps for `buyerId`, on this customer. */
  async function order(buyerId = userId, address = email) {
    const { organization } = await ensurePersonalOrganization({ id: buyerId, email: address });
    const { metadata } = hostedMembershipCheckout({
      userId: buyerId,
      organizationId: organization.id,
      customerId,
      priceId: `${PRO_PRODUCT}-annual`,
      productId: PRO_PRODUCT,
      stripePriceId: price.id,
      quantity: 1,
      origin: MEMBERSHIP_ORIGIN,
      country: "US",
      token: randomUUID(),
      live: true,
    });
    return { metadata, reference: buyerId };
  }
  if (!signedOut) await pay(await order(), first);
  const store = createSubscriptionStore(db, Date.now, async () => true);
  /** Stripe ends a plan, and its event reaches web: at once, or `later`. */
  function end(sub: string) {
    const plan = plans.find((row) => row.id === sub);
    assert.ok(plan);
    Object.assign(plan, { status: "canceled", ended_at: now + 1 });
    const snapshot = normalizeStripeBillingSnapshot(asStripe(plan), {
      id: `evt_end_${sub}`,
      kind: "subscription_deleted",
      createdAt: now + 1,
      observedAt: Date.now(),
    });
    return () => store.reconcile(snapshot, { owner: "cb", stripeCustomerId: customerId });
  }
  /** They choose the yearly plan on the pricing page. */
  const buy = (returnTo?: string) =>
    createMembershipCheckout({
      ...(returnTo ? { returnTo } : {}),
      user: { id: userId, email },
      offer: "individual",
      productId: PRO_PRODUCT,
      priceId: `${PRO_PRODUCT}-annual`,
      quantity: 1,
      quotedCents: String(proSeatCents("annual", 1)),
      requestOrigin: MEMBERSHIP_ORIGIN,
      country: "US",
    });
  /** They choose five yearly seats instead. */
  function buyTeam() {
    const quote = quoteTeam(
      { interval: "annual", quantity: 5 },
      { country: "US", mode: "live", pinnedPrice: price.id },
    );
    assert.ok(quote);
    return openTeamCheckout({
      buyer: { user: { id: userId, email } },
      quote,
      requestOrigin: MEMBERSHIP_ORIGIN,
    });
  }
  /** The order Stripe's page took last, as its payment reaches web. */
  function placed() {
    const form = opened.at(-1)?.form;
    assert.ok(form);
    const metadata = tagsOf(form, "metadata");
    // Stripe stamps the plan from its own copy, and delivery reads both.
    expect(tagsOf(form, "subscription_data[metadata]")).toEqual(metadata);
    return { metadata, reference: form.get("client_reference_id") ?? "" };
  }
  const seat = (sub: string) => hasCheckoutSeat(userId, checkoutSubscriptionId(sub), sub);
  const second = `sub_second${id}`;
  expect(await seat(first)).toBe(true);
  return {
    first,
    second,
    email,
    userId,
    customerId,
    customerMetadata,
    plans,
    stripeState,
    pool,
    id,
    order,
    opened,
    buy,
    buyTeam,
    placed,
    /** Where Stripe has each opened page, in order. */
    statuses: () => opened.map((_page, at) => sessions.get(`cs_live_again${at}${id}`)?.["status"]),
    /** The pages somebody could pay on now. */
    payable: () =>
      opened.flatMap((_page, at) => {
        const page = sessions.get(`cs_live_again${at}${id}`);
        return page?.["status"] === "open" && handedOut.has(String(page["id"]))
          ? [page["url"]]
          : [];
      }),
    /** Stripe says the plan isn't over, whatever web was told. */
    runAgain(sub: string, status = "active") {
      const plan = plans.find((row) => row.id === sub);
      assert.ok(plan);
      Object.assign(plan, { status, ended_at: null });
    },
    pay,
    /** Stripe's event for the last paid order. */
    delivered: () => delivered,
    /** They pay on the page that was opened last, and web hasn't heard yet. */
    payPage(sub: string) {
      const page = sessions.get(`cs_live_again${opened.length - 1}${id}`);
      assert.ok(page);
      const { metadata } = placed();
      plans.push({ id: sub, status: "active", ended_at: null, metadata });
      Object.assign(page, { status: "complete", payment_status: "paid", subscription: sub });
    },
    end,
    seat,
    toBuilder,
    portalAsked,
  };
}

type ReturningBuyer = Awaited<ReturnType<typeof returningBuyer>>;

/** One more ended plan on their customer, listed before their own or `last`. */
function beside(f: ReturningBuyer, metadata: Record<string, string>, last = false) {
  const plan = { id: `sub_beside${f.id}`, status: "canceled", ended_at: 1, metadata };
  if (last) f.plans.push(plan);
  else f.plans.unshift(plan);
}
const someoneElses = async (f: ReturningBuyer) => ({
  ...(await f.order()).metadata,
  userId: "someone-else",
});

/** What another person's signed-out purchase stamps: an intent, and no user. We know
 * that purchase, and whose it was. */
async function strangersGuestPlan(f: ReturningBuyer) {
  const signupIntentId = randomUUID();
  await f.pool.query(
    "INSERT INTO egghead_NativeSignupIntent (identityHmac, intentId, state, attempt, userId, expiresAt) VALUES (?, ?, 'fulfilled', 1, ?, UTC_TIMESTAMP(3) + INTERVAL 1 DAY)",
    [randomBytes(32).toString("hex"), signupIntentId, `stranger-${f.id}`],
  );
  const { metadata } = hostedSignupCheckout({
    signupIntentId,
    productId: PRO_PRODUCT,
    priceId: `${PRO_PRODUCT}-annual`,
    country: "US",
    stripePriceId: "price_synthetic",
    customerId: f.customerId,
    origin: MEMBERSHIP_ORIGIN,
  });
  expect(metadata).not.toHaveProperty("userId");
  return metadata;
}

/** The second order is paid and held: no seat, and Support hears of it. The alert names
 * the order, and its receipt and the one its later billing events find are both kept. */
async function heldSecond(f: ReturningBuyer, reason: string, attempt: () => Promise<unknown>) {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await attempt()).toEqual({ status: "skipped", reason });
    const session = `cs_live_${f.second}`;
    const detail = { sessionSuffix: checkoutSupportReference(session), reason };
    expect(errors).toHaveBeenCalledWith(
      `[egghead-subscriptions] alert=paid-checkout-without-access ${JSON.stringify(detail)}`,
    );
    expect(await f.seat(f.second)).toBe(false);
    expect(await hasCheckoutReceipt("access-alarm", session)).toBe(true);
    expect(await hasCheckoutReceipt("held", f.second)).toBe(true);
  } finally {
    errors.mockRestore();
  }
}

/** Until delivery's locking read of this customer is on the server and waits. */
async function untilCustomerLock(
  pool: ReturnType<typeof getEggheadMysqlPool>,
  customerId: string,
  deadline = Date.now() + 10_000,
): Promise<void> {
  const [waiting] = await pool.query(
    "SELECT id FROM information_schema.processlist WHERE info LIKE ? AND info LIKE '%for update'",
    [`%egghead_MerchantCustomer%${customerId}%`],
  );
  if (Array.isArray(waiting) && waiting.length > 0) return;
  if (Date.now() > deadline) throw new Error("Delivery never waited for the customer");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return untilCustomerLock(pool, customerId, deadline);
}

const OWNER_UNREAD = ["owner-unread", "plan-owner-unreadable"] as const;
const PLANS_UNREAD = ["plans-unread", "plans-unreadable"] as const;

describe.each([
  ["a customer that names them", false],
  ["a signed-out purchase's customer", true],
] as const)("buying again on %s", (_name, signedOut) => {
  // Manage asks the renewal resolver for the owner, which also reads this map.
  beforeAll(async () => {
    await getEggheadMysqlPool().query(
      "CREATE TABLE IF NOT EXISTS GrantSubscriptionMap (stripeSubscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, sourceId VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL)",
    );
  });
  it("delivers the second plan, and Manage opens it", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    expect(await f.seat(f.first)).toBe(false);
    expect(await f.pay(await f.order(), f.second)).toMatchObject({
      status: "active",
      seatCount: 1,
    });
    expect(await f.seat(f.second)).toBe(true);
    const billed = await getBillingSubscriptionForUser(f.userId);
    expect(billed?.id).toBe(checkoutSubscriptionId(f.second));
    expect(await getMembershipBillingPortalUrl(f.userId)).toBe(
      "https://billing.stripe.com/p/session/synthetic",
    );
    expect(f.portalAsked).toEqual([f.customerId]);
    const intent = f.customerMetadata["signup_intent_id"];
    expect(f.toBuilder).toEqual([
      {
        action: "portal",
        userId: f.userId,
        customerId: f.customerId,
        subscriptionId: f.second,
        ...(signedOut ? { signupIntentId: intent } : {}),
      },
    ]);
    expect(Boolean(intent)).toBe(signedOut);
  });

  it("the first plan's end can arrive after the second plan and takes only its own seat", async () => {
    const f = await returningBuyer(signedOut);
    const late = f.end(f.first);
    await f.pay(await f.order(), f.second);
    expect([await f.seat(f.first), await f.seat(f.second)]).toEqual([true, true]);
    await late();
    expect([await f.seat(f.first), await f.seat(f.second)]).toEqual([false, true]);
    expect((await getBillingSubscriptionForUser(f.userId))?.id).toBe(
      checkoutSubscriptionId(f.second),
    );
  });

  it("delivers an order that was already open when the first plan ended", async () => {
    const f = await returningBuyer(signedOut);
    const open = await f.order();
    await f.end(f.first)();
    expect(await f.pay(open, f.second)).toMatchObject({ status: "active", seatCount: 1 });
    expect([await f.seat(f.first), await f.seat(f.second)]).toEqual([false, true]);
  });

  const state = (change: Partial<ReturningBuyer["stripeState"]>) => (f: ReturningBuyer) =>
    Object.assign(f.stripeState, change);
  it.each([
    ["the first plan still runs", null, "stripe-history"],
    [
      "Stripe gives the first plan no end date",
      (f: ReturningBuyer) => f.plans.forEach((plan) => Object.assign(plan, { ended_at: null })),
      "stripe-history",
    ],
    [
      "someone else's ended plan is on their customer",
      async (f: ReturningBuyer) => beside(f, await someoneElses(f)),
      "unmatched-plan",
    ],
    ["an ended plan there names nobody", (f: ReturningBuyer) => beside(f, {}), "unmatched-plan"],
    ["the first plan left an open invoice", state({ invoices: ["open"] }), "owes"],
    ["the first plan left a draft invoice", state({ invoices: ["draft"] }), "owes"],
    [
      "the first plan left an uncollectible invoice",
      state({ invoices: ["uncollectible"] }),
      "owes",
    ],
    ["the customer has a debit balance", state({ balance: 100 }), "owes"],
    ["a payment was disputed", state({ disputed: true }), "disputed"],
  ] as const)(
    "holds the second plan, and tells Support, when %s",
    async (_reason, change, cause) => {
      const f = await returningBuyer(signedOut);
      if (change) {
        await f.end(f.first)();
        await change(f);
      }
      const order = await f.order();
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
      await heldSecond(f, "checkout-billing-overlap", () => f.pay(order, f.second));
      // The line beside the alert says why.
      const sessionSuffix = checkoutSupportReference(`cs_live_${f.second}`);
      const line = `[egghead-subscriptions] warning=checkout-held ${JSON.stringify({ sessionSuffix, cause })}`;
      expect(
        warnings.mock.calls.filter(([text]) => String(text).includes("checkout-held")),
      ).toEqual([[line]]);
      warnings.mockRestore();
    },
  );

  it("holds the second plan at once beside an ended one that names nobody, listed or not", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    const order = await f.order();
    f.stripeState.unlisted = f.second;
    // Without that plan, delivery waits until Stripe lists the payment.
    await expect(f.pay(order, f.second)).rejects.toThrow("Membership payment not visible yet");
    expect(await hasCheckoutReceipt("held", f.second)).toBe(false);
    beside(f, {});
    f.stripeState.listed = 0;
    await heldSecond(f, "checkout-billing-overlap", () => f.pay(order, f.second));
    expect(f.stripeState.listed).toBe(1);
  });

  // The same ended plan with their own name on it is no reason to hold.
  it("delivers beside another ended plan of their own", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    beside(f, (await f.order()).metadata);
    expect(await f.pay(await f.order(), f.second)).toMatchObject({ status: "active" });
    expect(await f.seat(f.second)).toBe(true);
  });

  it.each(["charges", "invoices"])(
    "tries again when the %s can't be read, and delivers once they can",
    async (list) => {
      const f = await returningBuyer(signedOut);
      await f.end(f.first)();
      f.stripeState.unread = list;
      const order = await f.order();
      const failed = await f.pay(order, f.second).catch((error: unknown) => error);
      expect(failed).toBeInstanceOf(EndedPlanUnreadError);
      expect(failed).toMatchObject({ unread: list });
      // Inngest gives up at once on this one, whatever wraps it.
      expect(failed).not.toBeInstanceOf(NonRetriableError);
      expect(await f.seat(f.second)).toBe(false);
      expect(await hasCheckoutReceipt("held", f.second)).toBe(false);
      f.stripeState.unread = "";
      expect(await f.pay(order, f.second)).toMatchObject({ status: "active", seatCount: 1 });
      expect(await f.seat(f.second)).toBe(true);
    },
  );

  it.each([
    // The first read of the customer fails, before anybody asks about plans.
    ["always", []],
    ["later", ['[egghead-subscriptions] alert=plan-customer-missing {"read":"plans"}']],
  ] as const)(
    "alarms Support when Stripe can't find a paid order's customer (%s)",
    async (missing, lines) => {
      const f = await returningBuyer(signedOut);
      await f.end(f.first)();
      const order = await f.order();
      f.stripeState.missing = missing;
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      onTestFinished(() => errors.mockRestore());
      const error = await f.pay(order, f.second).catch((failed: unknown) => failed);
      if (missing === "later") expect(error).toBeInstanceOf(MissingCustomerError);
      else expect(error).toMatchObject({ code: "resource_missing" });
      expect(error).not.toBeInstanceOf(NonRetriableError);
      expect(errors.mock.calls).toEqual(lines.map((line) => [line]));
      // Inngest tries again, and then says that somebody paid.
      await alertOnCheckoutRetriesExhausted({
        error,
        event: { data: { event: { data: { stripeEvent: f.delivered() } } } },
      });
      const detail = {
        sessionSuffix: checkoutSupportReference(`cs_live_${f.second}`),
        reason: "retries-exhausted",
      };
      expect(errors).toHaveBeenLastCalledWith(
        `[egghead-subscriptions] alert=paid-checkout-without-access ${JSON.stringify(detail)}`,
      );
      expect(await f.seat(f.second)).toBe(false);
    },
  );

  // Buying again is for someone signed in: their account is what proves the customer.
  it("sells them nothing signed out, and sends a sign-in link", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    // Their address has an account, so the pricing page sends a sign-in link.
    const mail = await planSignupStartEmail(
      { emailNormalized: f.email, plan: "annual", origin: MEMBERSHIP_ORIGIN },
      { ...runtimeSignupStartDeps(), route: async () => ({ kind: "existing_cb_account" }) },
    );
    expect(mail?.kind).toBe("sign_in");
    // Nor does a checkout link from before the account existed.
    const db = getMembershipDatabase();
    const now = new Date();
    const issued = await issueSignupCheckoutLink(db, {
      identityHmac: await signupIdentityHmac(f.email),
      emailNormalized: f.email,
      now,
    });
    expect(issued.kind).toBe(signedOut ? "fulfilled" : "issued");
    if (issued.kind === "issued") {
      const claimed = await claimSignupCheckoutLink(db, { linkToken: issued.linkToken, now });
      assert.ok(claimed);
      const refused = refusalLog("billing-elsewhere");
      expect(
        await openSignupCheckout(claimed, {
          priceId: `${PRO_PRODUCT}-annual`,
          quotedCents: String(proSeatCents("annual", 1)),
          plan: "annual",
          origin: MEMBERSHIP_ORIGIN,
          country: "US",
        }),
      ).toEqual({ kind: "refused", reason: "billing-elsewhere" });
      expect(refused()).toEqual(["stripe-history"]);
    }
    expect([f.opened, f.toBuilder]).toEqual([[], []]);
  });

  it.each([
    ["gone", "DELETE FROM egghead_MerchantCustomer WHERE identifier=?"],
    ["switched off", "UPDATE egghead_MerchantCustomer SET status=0 WHERE identifier=?"],
  ])("holds the second plan when our row for the customer is %s", async (_state, change) => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    const order = await f.order();
    await f.pool.query(change, [f.customerId]);
    await heldSecond(f, "checkout-buyer-unverified", () => f.pay(order, f.second));
  });

  it("waits for a change of the customer's owner, and then holds", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    const order = await f.order();
    const other = await f.pool.getConnection();
    try {
      await other.query("START TRANSACTION");
      await other.query("UPDATE egghead_MerchantCustomer SET userId=? WHERE identifier=?", [
        `other-${f.id}`,
        f.customerId,
      ]);
      await heldSecond(f, "checkout-buyer-unverified", async () => {
        const [held] = await Promise.all([
          f.pay(order, f.second),
          untilCustomerLock(f.pool, f.customerId).then(() => other.query("COMMIT")),
        ]);
        return held;
      });
    } finally {
      // Nothing is left to undo unless the wait above failed.
      await other.query("ROLLBACK");
      other.release();
    }
  });

  it("sells the second plan on the customer they have, and delivers it", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    expect(await f.buy()).toEqual({
      status: "ready",
      url: expect.stringContaining("https://checkout.stripe.com/c/pay/"),
    });
    expect(f.opened).toHaveLength(1);
    expect(f.opened[0]?.form.get("customer")).toBe(f.customerId);
    const intent = f.customerMetadata["signup_intent_id"];
    expect(f.toBuilder).toEqual([
      expect.objectContaining({ action: "checkout", userId: f.userId, customerId: f.customerId }),
    ]);
    // Their own plan here is over. That isn't an old-site plan, which needs routing.
    expect(f.toBuilder[0]).not.toHaveProperty("lapsedReturner");
    if (signedOut) expect(f.toBuilder[0]).toHaveProperty("signupIntentId", intent);
    else expect(f.toBuilder[0]).not.toHaveProperty("signupIntentId");
    expect(await f.pay(f.placed(), f.second)).toMatchObject({ status: "active", seatCount: 1 });
    expect(await f.seat(f.second)).toBe(true);
    // They have a plan again, so there is nothing more to sell.
    expect(await f.buy()).toEqual({ status: "refused", reason: "existing" });
    expect(f.opened).toHaveLength(1);
  });

  it("buys a third time once the second plan is over too", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await f.buy();
    await f.pay(f.placed(), f.second);
    await f.end(f.second)();
    expect(await f.buy()).toMatchObject({ status: "ready" });
    const third = `sub_third${f.id}`;
    expect(await f.pay(f.placed(), third)).toMatchObject({ status: "active" });
    expect([await f.seat(f.first), await f.seat(f.second), await f.seat(third)]).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("goes back from Stripe to the plan they chose", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await f.buy();
    expect(f.opened[0]?.form.get("cancel_url")).toBe(
      `${MEMBERSHIP_ORIGIN}/pricing?checkout=individual&plan=annual&cancelled=1`,
    );
  });

  it("opens the page an earlier release opened, when its answer was lost", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    f.stripeState.loseAnswer = "earlier";
    await expect(f.buy()).rejects.toThrow("Membership payments are unavailable");
    expect(await f.buy()).toEqual({
      status: "ready",
      url: expect.stringContaining("https://checkout.stripe.com/c/pay/"),
    });
    expect(f.opened).toHaveLength(1);
    expect(f.opened[0]?.form.get("cancel_url")).not.toContain("plan=");
    expect(f.statuses()).toEqual(["open"]);
  });

  it.each(["today", "earlier"] as const)(
    "after a lost answer (%s's release), another choice waits, then opens the only page they can reach",
    async (release) => {
      const f = await returningBuyer(signedOut);
      await f.end(f.first)();
      f.stripeState.loseAnswer = release;
      await expect(f.buy()).rejects.toThrow("Membership payments are unavailable");
      expect(await f.buy("/courses/synthetic")).toEqual({
        status: "refused",
        reason: "checkout-pending",
      });
      expect([f.opened.length, f.payable()]).toEqual([1, []]);
      const asked = Math.floor(Date.now() / 1000);
      onTestFinished(() => void vi.useRealTimers());
      // The first request may still be on its way for almost two minutes.
      vi.setSystemTime(Date.now() + 110_000);
      expect(await f.buy("/courses/synthetic")).toEqual({
        status: "refused",
        reason: "checkout-pending",
      });
      expect(f.opened).toHaveLength(1);
      vi.setSystemTime(Date.now() + 11_000);
      const other = await f.buy("/courses/synthetic");
      expect(other).toMatchObject({ status: "ready" });
      // Web never learned of the first page, so it stays open at Stripe until its 35
      // minutes are over. Nobody has its address.
      expect(f.statuses()).toEqual(["open", "open"]);
      expect(f.payable()).toEqual([expect.stringContaining("https://checkout.stripe.com/c/pay/")]);
      expect(other).toMatchObject({ url: f.payable()[0] });
      const until = Number(f.opened[0]?.form.get("expires_at"));
      expect(until).toBeGreaterThan(asked);
      expect(until).toBeLessThanOrEqual(asked + 35 * 60);
      // Back to the first choice: a new page again, never the lost one beside another.
      const back = await f.buy();
      expect(back).toMatchObject({ status: "ready" });
      expect(f.payable()).toHaveLength(1);
      expect(back).toMatchObject({ url: f.payable()[0] });
      expect(f.statuses()).toEqual(["open", "expired", "open"]);
    },
  );

  it.each([
    ["the same choice", undefined],
    ["another choice", "/courses/synthetic"],
  ])("two clicks at once, with %s, never open two pages", async (_choice, second) => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    const oneThere = gate();
    const bothThere = gate();
    const opens = gate();
    let arrivals = 0;
    f.stripeState.arrived = () => {
      arrivals += 1;
      (arrivals === 1 ? oneThere : bothThere).open();
    };
    f.stripeState.held = opens.passed;
    const clicks = [f.buy(), f.buy(second)];
    const answers = Promise.allSettled(clicks);
    // Stripe holds the first page until the other click has reached it too, or has its
    // answer. That answer can come before the first click gets to Stripe.
    await oneThere.passed;
    await Promise.race([
      bothThere.passed,
      ...clicks.map(async (click) => void (await Promise.allSettled([click]))),
    ]);
    expect(f.opened).toEqual([]);
    opens.open();
    // One click can fail or be told to wait. Whoever gets a page gets the same one.
    const urls = (await answers).flatMap((answer) =>
      answer.status === "fulfilled" && answer.value.status === "ready" ? [answer.value.url] : [],
    );
    expect(new Set(urls)).toEqual(new Set(f.payable()));
    expect(urls).not.toEqual([]);
    expect([f.opened.length, f.payable().length]).toEqual([1, 1]);
    // The fake holds that nothing is payable beside a new page.
    expect(await f.buy(second)).toMatchObject({ status: "ready" });
    expect(f.payable()).toHaveLength(1);
  });

  it("sells nothing more while a paid second plan is held", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await f.buy();
    const order = f.placed();
    // They dispute the first plan's payment while Stripe's page is open.
    f.stripeState.disputed = true;
    await heldSecond(f, "checkout-billing-overlap", () => f.pay(order, f.second));
    const causes = refusalLog("billing-elsewhere");
    expect(await f.buy()).toEqual({ status: "refused", reason: "billing-elsewhere" });
    // The payment they made still runs at Stripe, so nothing more is sold.
    expect(causes()).toEqual(["stripe-history"]);
    expect(f.opened).toHaveLength(1);
  });

  it("a second click opens the same page, and a changed choice closes it first", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    const one = await f.buy();
    expect(one).toMatchObject({ status: "ready" });
    expect(await f.buy()).toEqual(one);
    expect(f.opened).toHaveLength(1);
    const { metadata } = f.placed();
    f.toBuilder.length = 0;
    const other = await f.buy("/courses/synthetic");
    expect(other).toMatchObject({ status: "ready" });
    expect(other).not.toEqual(one);
    expect(f.opened).toHaveLength(2);
    expect(f.statuses()).toEqual(["expired", "open"]);
    // The old page is closed before the new one is asked for.
    expect(f.toBuilder).toEqual([
      {
        action: "expire",
        userId: f.userId,
        customerId: f.customerId,
        organizationId: metadata["organizationId"],
        attempt: metadata["egghead_checkout_id"],
        sessionId: expect.stringMatching(/^cs_live_/),
        ...(signedOut ? { signupIntentId: f.customerMetadata["signup_intent_id"] } : {}),
      },
      expect.objectContaining({ action: "checkout", returnTo: "/courses/synthetic" }),
    ]);
  });

  it.each([
    ["refuses to close the old page", "refused", ["open"]],
    ["closes it and web never hears", "lost to web", ["expired"]],
  ] as const)("opens no second page when Stripe %s", async (_what, closing, left) => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await f.buy();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    f.stripeState.closing = closing;
    expect(await f.buy("/courses/synthetic")).toEqual({
      status: "refused",
      reason: "checkout-pending",
    });
    expect(f.statuses()).toEqual(left);
    // Their next click closes it, or finds it closed, and opens the one page.
    f.stripeState.closing = "";
    expect(await f.buy("/courses/synthetic")).toMatchObject({ status: "ready" });
    expect(f.statuses()).toEqual(["expired", "open"]);
  });

  it("looks again when Stripe's answer to the close is lost, and opens the one page", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await f.buy();
    f.stripeState.closing = "lost to builder";
    expect(await f.buy("/courses/synthetic")).toMatchObject({ status: "ready" });
    expect(f.statuses()).toEqual(["expired", "open"]);
  });

  it("opens no second page when the old one was just paid", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await f.buy();
    f.payPage(f.second);
    const causes = refusalLog("billing-elsewhere");
    expect(await f.buy("/courses/synthetic")).toEqual({
      status: "refused",
      reason: "billing-elsewhere",
    });
    expect(causes()).toEqual(["stripe-history"]);
    // Paid a moment later, after the billing check: builder reads the page first.
    f.plans.pop();
    expect(await f.buy("/courses/synthetic")).toEqual({
      status: "refused",
      reason: "checkout-pending",
    });
    expect(f.statuses()).toEqual(["complete"]);
  });

  it("opens no second page when they pay just before the close, and Stripe refuses it", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await f.buy();
    f.stripeState.closing = "paid first";
    expect(await f.buy("/courses/synthetic")).toEqual({
      status: "refused",
      reason: "checkout-pending",
    });
    expect(f.statuses()).toEqual(["complete"]);
  });

  const running = (status: string) => (f: ReturningBuyer) => f.runAgain(f.first, status);
  const refusedAs = {
    stripe: "stripe-history",
    unmatched: "unmatched-plan",
    owes: "owes",
    disputed: "disputed",
  } as const;
  it.each([
    ...["active", "trialing", "past_due", "unpaid", "paused", "incomplete"].map(
      (status) => [`the first plan is ${status} at Stripe`, running(status), "stripe"] as const,
    ),
    [
      "someone else's ended plan is listed before theirs",
      async (f: ReturningBuyer) => beside(f, await someoneElses(f)),
      "unmatched",
    ],
    [
      "someone else's ended plan is listed after theirs",
      async (f: ReturningBuyer) => beside(f, await someoneElses(f), true),
      "unmatched",
    ],
    [
      "another signed-out purchase's ended plan is on their customer",
      async (f: ReturningBuyer) => beside(f, await strangersGuestPlan(f)),
      "unmatched",
    ],
    ["an ended plan there names nobody", (f: ReturningBuyer) => beside(f, {}), "unmatched"],
    ["they have an open invoice", state({ invoices: ["open"] }), "owes"],
    ["they have an uncollectible invoice", state({ invoices: ["uncollectible"] }), "owes"],
    ["they have a draft invoice", state({ invoices: ["draft"] }), "owes"],
    ["they disputed a payment", state({ disputed: true }), "disputed"],
  ] as const)("sells nothing when %s", async (_reason, change, cause) => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    await change(f);
    const causes = refusalLog("billing-elsewhere");
    expect(await f.buy()).toEqual({ status: "refused", reason: "billing-elsewhere" });
    expect(causes()).toEqual([refusedAs[cause]]);
    expect([f.opened, f.toBuilder]).toEqual([[], []]);
  });

  it("sells nothing on a customer that was deleted at Stripe", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    f.stripeState.deleted = true;
    const causes = refusalLog("billing-elsewhere");
    expect(await f.buy()).toEqual({ status: "refused", reason: "billing-elsewhere" });
    // Its record is gone, and with it the intent that would prove whose plan it was. For
    // someone signed in, `owes` also stands for a customer that nobody can sell on.
    expect(causes()).toEqual([signedOut ? "unmatched-plan" : "owes"]);
    expect([f.opened, f.toBuilder]).toEqual([[], []]);
  });

  it.each([
    ["charges", "charges-unread", "charges-unreadable"],
    ["invoices", "invoices-unread", "invoices-unreadable"],
    ["customer", "owner-unread", "plan-owner-unreadable"],
    // For a signed-out purchase's customer, the proof of the owner reads them first.
    ["subscriptions", ...(signedOut ? OWNER_UNREAD : PLANS_UNREAD)],
  ])("asks them to try again when the %s can't be read", async (what, cause, alert) => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    f.stripeState.unread = what === "customer" ? `customers/${f.customerId}` : what;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    const causes = refusalLog("checkout-retry");
    expect(await f.buy()).toEqual({ status: "refused", reason: "checkout-retry" });
    expect(causes()).toEqual([cause]);
    expect([f.opened, f.toBuilder]).toEqual([[], []]);
    // A key without the right stops every such buyer, so the first one is an alert.
    expect(errors.mock.calls).toEqual([
      [
        `[egghead-subscriptions] alert=${alert} {"name":"Error","type":"StripePermissionError","code":null}`,
      ],
    ]);
    // Once Stripe answers, they can buy.
    f.stripeState.unread = "";
    expect(await f.buy()).toMatchObject({ status: "ready" });
  });

  it("sends them to Support when Stripe doesn't have their customer", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    f.stripeState.missing = "always";
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => errors.mockRestore());
    const causes = refusalLog();
    expect(await f.buy()).toEqual({ status: "refused", reason: "contact-support" });
    expect(causes()).toEqual(["customer-missing"]);
    expect(errors.mock.calls).toEqual([
      ['[egghead-subscriptions] alert=plan-customer-missing {"read":"owner"}'],
    ]);
    expect([f.opened, f.toBuilder]).toEqual([[], []]);
  });

  it(`a team buyer still goes to Support, ${signedOut ? "before billing is asked" : "because of the earlier plan"}`, async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    const causes = refusalLog();
    expect(await f.buyTeam()).toBe("/checkout/support");
    // A finished signup keeps its one order row, so that buyer stops before billing.
    expect(causes()).toEqual([signedOut ? "team-attempt-blocked" : "team-earlier-plan"]);
    expect(f.opened).toEqual([]);
  });

  it("never delivers to anyone but the customer's owner", async () => {
    const f = await returningBuyer(signedOut);
    await f.end(f.first)();
    const other = `other-${f.id}`;
    const email = `${other}@example.invalid`;
    await f.pool.query(
      "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
      [other, email],
    );
    const order = await f.order(other, email);
    await heldSecond(f, "checkout-buyer-unverified", () => f.pay(order, f.second));
    expect(await hasCheckoutSeat(other, checkoutSubscriptionId(f.second), f.second)).toBe(false);
    expect(await getMembershipBillingPortalUrl(other)).toBeNull();
    expect(f.portalAsked).toEqual([]);
  });
});

// Our rows naming someone else are not enough when Stripe's customer names its user.
it("never opens a named customer's bill for anyone else", async () => {
  const f = await returningBuyer(false);
  await f.end(f.first)();
  await f.pay(await f.order(), f.second);
  const other = `other-${f.id}`;
  await f.pool.query(
    "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
    [other, `${other}@example.invalid`],
  );
  const rowsName = async (id: string) => {
    await f.pool.query(
      "UPDATE egghead_Subscription SET fields=JSON_SET(fields,'$.ownerId',?) WHERE id=?",
      [id, checkoutSubscriptionId(f.second)],
    );
    await f.pool.query("UPDATE egghead_MerchantCustomer SET userId=? WHERE identifier=?", [
      id,
      f.customerId,
    ]);
  };
  await rowsName(other);
  expect((await getBillingSubscriptionForUser(other))?.id).toBe(checkoutSubscriptionId(f.second));
  expect(await getMembershipBillingPortalUrl(other)).toBeNull();
  expect([f.portalAsked, f.toBuilder]).toEqual([[], []]);
  await rowsName(f.userId);
  expect(await getMembershipBillingPortalUrl(f.userId)).toBe(
    "https://billing.stripe.com/p/session/synthetic",
  );
});

// A customer from a signed-out purchase names nobody, so our own rows decide whose
// bill it is. A customer that names its user never asks them.
it("opens a signed-out buyer's second plan only while our own rows say it's theirs", async () => {
  await getEggheadMysqlPool().query(
    "CREATE TABLE IF NOT EXISTS GrantSubscriptionMap (stripeSubscriptionId VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY, sourceId VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL)",
  );
  const f = await returningBuyer(true);
  await f.end(f.first)();
  await f.pay(await f.order(), f.second);
  const other = `other-${f.id}`;
  await f.pool.query(
    "INSERT INTO egghead_User (id,email,fields,emailVerified) VALUES (?,?,JSON_OBJECT(),UTC_TIMESTAMP(3))",
    [other, `${other}@example.invalid`],
  );
  const planOwner = (id: string) =>
    f.pool.query(
      "UPDATE egghead_Subscription SET fields=JSON_SET(fields,'$.ownerId',?) WHERE id=?",
      [id, checkoutSubscriptionId(f.second)],
    );
  const customerOwner = (id: string) =>
    f.pool.query("UPDATE egghead_MerchantCustomer SET userId=? WHERE identifier=?", [
      id,
      f.customerId,
    ]);
  const refuses = async () => {
    expect(await getMembershipBillingPortalUrl(f.userId)).toBeNull();
    expect(await getMembershipBillingPortalUrl(other)).toBeNull();
  };
  // The plan's row names someone else, and then the customer's row does.
  await planOwner(other);
  await refuses();
  await planOwner(f.userId);
  await customerOwner(other);
  await refuses();
  expect([f.portalAsked, f.toBuilder]).toEqual([[], []]);
  await customerOwner(f.userId);
  expect(await getMembershipBillingPortalUrl(f.userId)).toBe(
    "https://billing.stripe.com/p/session/synthetic",
  );
  await f.pool.query("DELETE FROM egghead_MerchantCustomer WHERE identifier=?", [f.customerId]);
  await refuses();
  expect(f.portalAsked).toHaveLength(1);
});

// The lesson someone came from, all the way to their welcome mail. The rows, delivery,
// the mail's text and builder's own rules are real. Stripe, Postmark and the network
// hop are fakes, and so is routing's answer: this database has no account lookup table.
async function newBuyer() {
  const price = { ...proFixturePrice("annual"), livemode: true };
  const key = randomBytes(32).toString("hex");
  const id = randomBytes(12).toString("hex");
  const email = `lesson-${id}@example.invalid`;
  const customerId = `cus_lesson${id}`;
  const sessionId = `cs_live_lesson${id}`;
  const sub = `sub_lesson${id}`;
  const now = Math.floor(Date.now() / 1000);
  const cents = proSeatCents("annual", 1);
  const env: Record<string, string> = {
    EGGHEAD_PRO_PRODUCT: price.product,
    EGGHEAD_PRO_ANNUAL_PRICE: price.id,
    SUBSCRIPTION_BUILDER_HMAC_KEY: key,
    EGGHEAD_MEMBERSHIP_ADAPTER: "1",
    EGGHEAD_MEMBERSHIP_SALES: "1",
    EGGHEAD_NATIVE_SIGNUP_ENABLED: "1",
  };
  for (const [name, value] of Object.entries({
    ...env,
    EGGHEAD_SUBSCRIPTION_CHECKOUT_ENABLED: "1",
    EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: key,
    NEXT_PUBLIC_APP_URL: MEMBERSHIP_ORIGIN,
    AUTH_URL: MEMBERSHIP_ORIGIN,
    EGGHEAD_LOGIN_ONLY_CANARY: "1",
    SEND_EMAILS: "true",
    POSTMARK_API_KEY: "synthetic",
    POSTMARK_FROM_EMAIL: "egghead <fixture@example.invalid>",
  }))
    vi.stubEnv(name, value);

  /** Another customer with their address, and every request about it. */
  const nobodys = `cus_nobodys${id}`;
  const aboutNobodys: string[] = [];
  const at = {
    nobodysCustomer: false,
    /** The page opens, but its answer never arrives. */
    loseAnswer: false,
    /** They pay on the first page: by now, as another click is told that its request
     * differs, or as builder asks for the first one again. */
    paid: false,
    paysWhenRefused: false,
    paysMeanwhile: false,
  };
  /** Every order that reached Stripe's page, as it was asked for, and its key. */
  const asked: URLSearchParams[] = [];
  const keys: string[] = [];
  let customerMetadata: Record<string, string> = {};
  /** Stripe makes one page for each key. */
  const pages = new Map<string, { form: string; page: Record<string, unknown> }>();
  const customer = () => ({
    id: customerId,
    object: "customer",
    email,
    livemode: true,
    balance: 0,
    metadata: customerMetadata,
  });
  const firstPage = () => [...pages.values()][0]?.page;
  const subscription = () => ({
    id: sub,
    customer: customerId,
    livemode: true,
    status: "active",
    created: now,
    cancel_at_period_end: false,
    metadata: firstPage()?.["metadata"],
    items: {
      has_more: false,
      data: [{ quantity: 1, price, current_period_end: now + 365 * 86400 }],
    },
  });
  /** Stripe's own record of a page, now. */
  const current = (page = firstPage()) => ({
    ...page,
    ...(at.paid && page === firstPage()
      ? { status: "complete", payment_status: "paid", subscription: sub, url: null }
      : {}),
  });
  async function create(request: Request) {
    const form = new URLSearchParams(await request.text());
    const idempotencyKey = request.headers.get("idempotency-key") ?? "";
    expect(idempotencyKey).toMatch(/^egghead-signup-checkout:/);
    asked.push(form);
    keys.push(idempotencyKey);
    const known = pages.get(idempotencyKey);
    // Stripe answers a known key only for exactly the same request.
    if (known && known.form !== form.toString()) {
      if (at.paysWhenRefused) at.paid = true;
      return Response.json({ error: { type: "idempotency_error" } }, { status: 400 });
    }
    // A repeat gets the first answer again: still "open", whatever happened since.
    const pageId = pages.size === 0 ? sessionId : `${sessionId}n${pages.size + 1}`;
    const page = known?.page ?? {
      ...completedSubscriptionCheckout.data.object,
      id: pageId,
      object: "checkout.session",
      livemode: true,
      status: "open",
      mode: "subscription",
      payment_status: "unpaid",
      payment_intent: null,
      payment_method_types: ["card"],
      currency: "usd",
      amount_subtotal: cents,
      amount_total: cents,
      customer: customerId,
      subscription: null,
      invoice: null,
      created: now,
      client_reference_id: form.get("client_reference_id"),
      metadata: tagsOf(form, "metadata"),
      expires_at: Number(form.get("expires_at")),
      success_url: form.get("success_url"),
      cancel_url: form.get("cancel_url"),
      url: `https://checkout.stripe.com/c/pay/${pageId}`,
    };
    pages.set(idempotencyKey, { form: form.toString(), page });
    if (at.loseAnswer) {
      at.loseAnswer = false;
      throw new TypeError("synthetic lost answer");
    }
    if (at.paysMeanwhile) at.paid = true;
    return Response.json(page);
  }
  const http = Stripe.createFetchHttpClient(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname.replace("/v1/", "");
      if (at.nobodysCustomer && url.href.includes(nobodys)) {
        aboutNobodys.push(`${request.method} ${path.replace(nobodys, "it")}`);
        return path === `customers/${nobodys}`
          ? Response.json({ ...customer(), id: nobodys, metadata: {} })
          : stripeList([]);
      }
      const expands = (field: string) =>
        [...url.searchParams].some(([name, value]) => name.startsWith("expand") && value === field);
      if (path === "checkout/sessions" && request.method === "POST") return create(request);
      const all = [...pages.values()].map(({ page }): Record<string, unknown> => current(page));
      if (path === "checkout/sessions") {
        // As at Stripe, a list has only what it was asked for.
        const wanted = ["customer", "status"].flatMap((field) => {
          const value = url.searchParams.get(field);
          return value ? [[field, value] as const] : [];
        });
        return stripeList(
          all.filter((page) => wanted.every(([field, value]) => page[field] === value)),
        );
      }
      const one = all.find(({ id: known }) => path === `checkout/sessions/${String(known)}`);
      if (one)
        return Response.json({
          ...one,
          ...(expands("customer") ? { customer: customer() } : {}),
          ...(expands("subscription") ? { subscription: subscription() } : {}),
        });
      if (path === `prices/${price.id}`) return Response.json(price);
      if (path === `products/${price.product}`)
        return Response.json({ ...proFixtureProduct, livemode: true });
      if (path === "customers" && request.method === "POST") {
        customerMetadata = tagsOf(new URLSearchParams(await request.text()), "metadata");
        return Response.json(customer());
      }
      if (path === "customers" || path === "customers/search")
        return stripeList([
          ...(at.nobodysCustomer ? [{ ...customer(), id: nobodys, metadata: {} }] : []),
          ...(Object.keys(customerMetadata).length ? [customer()] : []),
        ]);
      if (path === `customers/${customerId}`) return Response.json(customer());
      if (path === "subscriptions") return stripeList(at.paid ? [subscription()] : []);
      if (path === `subscriptions/${sub}`) return Response.json(subscription());
      if (path === "invoices") return stripeList([]);
      throw new Error(`Unexpected Stripe request: ${request.method} ${path}`);
    },
  );
  const paymentsAdapter = new MembershipStripePaymentAdapter({
    stripeToken: "rk_live_synthetic",
    stripeWebhookSecret: key,
  });
  const stripe = new Stripe("rk_live_synthetic", { httpClient: http, maxNetworkRetries: 0 });
  paymentsAdapter.stripe = stripe;
  fixture.provider.mockReturnValue({ options: { paymentsAdapter } });
  sellOnly(paymentsAdapter, price, "annual");
  fixture.subscription.mockImplementation(async (_provider: unknown, subId: string) =>
    stripe.subscriptions.retrieve(subId),
  );
  const mails: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!url.startsWith("https://builder.egghead.io/")) {
      expect(new URL(url).hostname).toBe("api.postmarkapp.com");
      const mail: unknown = await new Request(url, init).json();
      const { To, TextBody } = z.object({ To: z.string(), TextBody: z.string() }).parse(mail);
      expect(To).toBe(email);
      mails.push(TextBody);
      return Response.json({});
    }
    return handleMembershipRequest(new Request(url, init), MEMBER_PATH, async () => stripe, {
      ...env,
      VERCEL_ENV: "production",
      VERCEL_PROJECT_ID: "prj_OtARiXifs2peRMefbLqjN0PxguRg",
      STRIPE_SECRET_TOKEN: "sk_live_synthetic",
    });
  });
  const db = getMembershipDatabase();
  const identityHmac = await signupIdentityHmac(email);
  /** They confirm the address from a lesson, and click Continue in the mail. */
  async function click(returnTo: string | null = null) {
    const link = await issueSignupCheckoutLink(db, {
      identityHmac,
      emailNormalized: email,
      now: new Date(),
    });
    assert.equal(link.kind, "issued");
    return continueSignupCheckout(
      {
        linkToken: link.linkToken,
        returnTo,
        selection: {
          priceId: `${PRO_PRODUCT}-annual`,
          quotedCents: String(cents),
          plan: "annual",
          origin: MEMBERSHIP_ORIGIN,
          country: "US",
        },
      },
      {
        ...runtimeSignupCheckoutDeps(MEMBERSHIP_ORIGIN),
        route: async () => ({ kind: "cb_new" }),
      },
    );
  }
  return {
    at,
    asked,
    email,
    customerId,
    aboutNobodys,
    /** How many pages there are at Stripe, and under how many keys they were asked for. */
    opened: () => [pages.size, new Set(keys).size],
    click,
    mails,
    page: { kind: "redirect", url: `https://checkout.stripe.com/c/pay/${sessionId}` },
    /** Stripe's own record has whatever address the test puts there. */
    readdress: (success_url: unknown) => Object.assign(firstPage() ?? {}, { success_url }),
    /** They pay, and web's delivery runs. `saved` stands in for the lesson in the job's
     * own record, read again after each step. */
    async pay(saved?: unknown) {
      const reread = (field: string, value: unknown) =>
        saved !== undefined && field === "returnTo" ? saved : value;
      at.paid = true;
      fixture.paidRoute.mockResolvedValueOnce({ kind: "cb_new" });
      const result = await runCheckoutCreation(
        {
          ...completedSubscriptionCheckout,
          id: `evt_${id}`,
          created: now,
          object: "event",
          livemode: true,
          // The webhook drops both addresses from the event before it is stored.
          data: { object: { ...current(), success_url: "", cancel_url: null } },
        },
        {
          run: async (_name, work, ...args) =>
            JSON.parse(JSON.stringify(await work(...args)), reread),
          sendEvent: async () => ({ ids: ["fixture"] }),
          waitForEvent: async () => {
            throw new Error("Unexpected wait");
          },
        },
        randomUUID(),
      );
      return result;
    },
    /** Where the one welcome mail's link leads. */
    welcomedTo() {
      expect(mails).toHaveLength(1);
      const link = new URL(/https:\S+/.exec(mails[0] ?? "")?.[0] ?? "");
      expect(link.origin + link.pathname).toBe(MEMBERSHIP_ORIGIN + "/signin/link");
      return link.searchParams.get("next");
    },
  };
}

/** The lesson in both addresses of one order. */
const back = (form: URLSearchParams) =>
  [form.get("success_url"), form.get("cancel_url")].map((address) =>
    new URL(address ?? "").searchParams.get("returnTo"),
  );
/** Everything else of it. */
const purchase = (form: URLSearchParams) =>
  [...form].map(([name, value]) => {
    if (name !== "success_url" && name !== "cancel_url") return [name, value];
    const address = new URL(value);
    address.searchParams.delete("returnTo");
    return [name, address.href];
  });

describe("a new member's way back to the lesson they came from", () => {
  it("goes to Stripe's page, and from there into the welcome mail", async () => {
    const f = await newBuyer();
    expect(await f.click("/lessons/first")).toEqual(f.page);
    expect(f.asked.map(back)).toEqual([["/lessons/first", "/lessons/first"]]);
    expect(await f.pay()).toMatchObject({ status: "active", seatCount: 1 });
    expect(f.welcomedTo()).toBe("/lessons/first");
  });

  // An address can have had an owner before them (docs/runbooks/member-email-change.md).
  it("somebody's old customer has their address: they get their own, and that one is only read", async () => {
    const f = await newBuyer();
    f.at.nobodysCustomer = true;
    expect(await f.click()).toEqual(f.page);
    expect(f.asked.map((form) => form.get("customer"))).toEqual([f.customerId]);
    expect(await f.pay()).toMatchObject({ status: "active", seatCount: 1 });
    expect(f.aboutNobodys.length).toBeGreaterThan(0);
    expect(f.aboutNobodys.filter((request) => !request.startsWith("GET "))).toEqual([]);
    const [mapped] = await getEggheadMysqlPool().query(
      "SELECT mc.identifier FROM egghead_MerchantCustomer mc JOIN egghead_User u ON u.id = mc.userId WHERE u.email = ?",
      [f.email],
    );
    expect(mapped).toEqual([{ identifier: f.customerId }]);
  });

  it("without a lesson, everything stays as it was", async () => {
    const f = await newBuyer();
    expect(await f.click()).toEqual(f.page);
    expect(f.asked.map(back)).toEqual([[null, null]]);
    expect(await f.pay()).toMatchObject({ status: "active" });
    expect(f.welcomedTo()).toBe("/");
  });

  it.each([
    ["missing", null],
    ["someone else's", "https://elsewhere.example/signup/thanks?returnTo=%2Flessons%2Ffirst"],
    ["unreadable", "not an address"],
  ])(
    "a paid page whose address is %s still gives the seat and today's mail",
    async (_name, address) => {
      const f = await newBuyer();
      await f.click("/lessons/first");
      f.readdress(address);
      expect(await f.pay()).toMatchObject({ status: "active", seatCount: 1 });
      expect(f.welcomedTo()).toBe("/");
    },
  );

  it.each([7, null, { lesson: "/lessons/first" }, "//elsewhere.example"])(
    "a job whose record has %j for a lesson still gives the seat and today's mail",
    async (saved) => {
      const f = await newBuyer();
      await f.click("/lessons/first");
      expect(await f.pay(saved)).toMatchObject({ status: "active", seatCount: 1 });
      expect(f.welcomedTo()).toBe("/");
    },
  );

  /** The second lesson is refused under the same key, then the first request goes again. */
  function expectOnePage(f: Awaited<ReturnType<typeof newBuyer>>) {
    expect(f.opened()).toEqual([1, 1]);
    expect(f.asked.map(back)).toEqual([
      ["/lessons/first", "/lessons/first"],
      ["/lessons/second", "/lessons/second"],
      ["/lessons/first", "/lessons/first"],
    ]);
    // Nothing else of the order changed on the way.
    const [first, ...again] = f.asked.map(purchase);
    expect(again).toEqual([first, first]);
  }

  it("the answer got lost and they come back from another lesson: the page they have, and its lesson", async () => {
    const f = await newBuyer();
    f.at.loseAnswer = true;
    await expect(f.click("/lessons/first")).rejects.toThrow("unavailable");
    expect(await f.click("/lessons/second")).toEqual(f.page);
    expectOnePage(f);
    await f.pay();
    expect(f.welcomedTo()).toBe("/lessons/first");
  });

  it.each([
    ["before builder looks for it", "paysWhenRefused"],
    ["as builder asks for it again", "paysMeanwhile"],
  ] as const)(
    "a click from another lesson, and they pay on that page %s: already paid, no second page",
    async (_when, moment) => {
      const f = await newBuyer();
      f.at.loseAnswer = true;
      await expect(f.click("/lessons/first")).rejects.toThrow("unavailable");
      f.at[moment] = true;
      expect(await f.click("/lessons/second")).toEqual({ kind: "refused", reason: "already-paid" });
      expect(f.at.paid).toBe(true);
      expectOnePage(f);
      // Their one order is delivered as ever, with its own lesson.
      expect(await f.pay()).toMatchObject({ status: "active", seatCount: 1 });
      expect(f.welcomedTo()).toBe("/lessons/first");
    },
  );

  it("they had already paid on it: the running plan stops the click before builder is asked", async () => {
    const f = await newBuyer();
    f.at.loseAnswer = true;
    await expect(f.click("/lessons/first")).rejects.toThrow("unavailable");
    f.at.paid = true;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await f.click("/lessons/second")).toEqual({
        kind: "refused",
        reason: "billing-elsewhere",
      });
    } finally {
      warn.mockRestore();
    }
    expect(f.asked).toHaveLength(1);
  });
});
