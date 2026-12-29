import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { isMembershipApex } from "../membership-host";
import { isMembershipCustomer } from "@egghead/core/membership-offer";
import type { StripePaymentAdapter } from "@coursebuilder/commerce/stripe-provider";
import {
  MEMBER_PATH,
  signMembershipRequest,
  openMembershipReply,
  isMembershipKey,
  type MembershipRequest,
  type TeamCheckoutRequest,
  type TeamExpiryRequest,
} from "@egghead/core/membership-request";
import { checkedTeamQuote, teamOrderKey } from "@egghead/core/team-offer";
import { isSessionSettled, readSessionBilling } from "@egghead/core/session-billing";
import {
  matchesTeamTerms,
  readTeamSession,
  readTriedTeamSession,
} from "@egghead/core/team-session";
import { membershipCheckoutOrigin, subscriptionCheckoutReady } from "./configuration";
import { DISPUTE_CANCEL_OUTCOMES } from "./dispute-cancel";
import type { PaymentAttempt, PaymentObservation } from "./team-attempt";
import { FixedMessageError, reportSubscriptionAlert } from "./alerts";
import { productionWriterRequested, subscriptionWriterOptions } from "./production";

function unavailable(): never {
  throw new FixedMessageError("Membership payments are unavailable");
}

/** Whether each action opens a Stripe page that returns to our site. Builder
 * requires the apex flag on exactly these once the domain moves, so every
 * action must say: a new one doesn't compile until it does. */
const OPENS_STRIPE_PAGE: Record<MembershipRequest["action"], boolean> = {
  customer: false,
  checkout: true,
  expire: false,
  portal: true,
  "adopted-portal": true,
  "rails-portal": true,
  "guest-portal": true,
  "signup-checkout": true,
  "signup-expire": false,
  "team-checkout": true,
  "team-signup-checkout": true,
  "expire-team-checkout": false,
  "expire-team-signup-checkout": false,
  "dispute-cancel": false,
};

async function submit(input: MembershipRequest): Promise<unknown> {
  if (
    (input.action === "team-checkout" || input.action === "team-signup-checkout") &&
    (!teamCheckoutEnabled() ||
      (input.action === "team-signup-checkout" &&
        process.env["EGGHEAD_NATIVE_SIGNUP_ENABLED"] !== "1"))
  )
    unavailable();
  const key = process.env["SUBSCRIPTION_BUILDER_HMAC_KEY"];
  if (!productionWriterRequested() || !isMembershipKey(key)) unavailable();
  subscriptionWriterOptions();
  // Bind the expected destination to the signed operation. A staggered rollout
  // must fail closed rather than open a payment on the wrong domain.
  const body = JSON.stringify(
    OPENS_STRIPE_PAGE[input.action] && isMembershipApex() ? { ...input, apex: true } : input,
  );
  const headers = signMembershipRequest(MEMBER_PATH, body, key);
  try {
    const token = await getVercelOidcToken();
    if (!token) unavailable();
    const result = await fetch("https://builder.egghead.io/api/egghead/membership", {
      method: "POST",
      body,
      headers: { ...headers, "x-vercel-trusted-oidc-idp-token": token },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (result.ok && result.headers.get("content-type")?.startsWith("application/json"))
      return openMembershipReply(await result.json(), key, new Headers(headers));
  } catch {
    // Never report a URL, customer or response body to application logs.
  }
  console.warn("Membership payment request unavailable", {
    action: input.action,
    requestId: headers["x-membership-id"],
  });
  return unavailable();
}

type Client = StripePaymentAdapter["stripe"];
const customerReference = z.object({ id: z.string().regex(/^cus_[a-zA-Z0-9]+$/) });
const hostedSession = z.object({
  id: z.string().regex(/^cs_live_[a-zA-Z0-9]+$/),
  url: z
    .url()
    .refine((url) => URL.canParse(url) && new URL(url).origin === "https://checkout.stripe.com"),
  expires_at: z.number().int().positive(),
  livemode: z.literal(true),
});

/** The web app can read the new customer but cannot change an existing one. */
export function builderCustomers(stripe: Client, userId: string) {
  return {
    retrieve: (id: string) => stripe.customers.retrieve(id),
    create: async ({ email }: { email: string }) => {
      const result = customerReference.safeParse(
        await submit({ action: "customer", userId, email }),
      );
      if (!result.success) unavailable();
      const customer = await stripe.customers.retrieve(result.data.id);
      if (
        customer.deleted ||
        !customer.livemode ||
        customer.id !== result.data.id ||
        customer.email !== email ||
        !isMembershipCustomer(customer.metadata, userId)
      )
        unavailable();
      return customer;
    },
    update: async () => unavailable(),
  };
}

export async function builderCheckout(input: Extract<MembershipRequest, { action: "checkout" }>) {
  const session = hostedSession.safeParse(await submit(input));
  if (!session.success) unavailable();
  return session.data;
}

/** Native signup's live session, opened by the builder for a new guest customer. */
export async function builderSignupCheckout(
  input: Extract<MembershipRequest, { action: "signup-checkout" }>,
) {
  const session = z
    .union([
      z.strictObject({ kind: z.literal("refused"), reason: z.literal("debit-balance") }),
      // Web reads the session's expiry from Stripe, so a builder that leaves it
      // out of the reply must not strand a session it has already made.
      hostedSession.omit({ expires_at: true }),
    ])
    .safeParse(await submit(input));
  if (!session.success) unavailable();
  return session.data;
}

/** Close one native signup session through the builder (Sol r2 pay p1, p3, p4). */
export async function expireBuilderSignupCheckout(
  input: Extract<MembershipRequest, { action: "signup-expire" }>,
) {
  const result = z
    .object({ status: z.enum(["expired", "complete"]) })
    .safeParse(await submit(input));
  if (!result.success) unavailable();
  return result.data.status;
}

export async function expireBuilderCheckout(
  input: Extract<MembershipRequest, { action: "expire" }>,
) {
  const result = z
    .object({ status: z.enum(["expired", "complete"]) })
    .safeParse(await submit(input));
  if (!result.success) unavailable();
  return result.data.status;
}

export async function builderPortal(
  input: Extract<
    MembershipRequest,
    { action: "portal" | "adopted-portal" | "rails-portal" | "guest-portal" }
  >,
) {
  const result = z
    .object({
      url: z
        .url()
        .refine((url) => URL.canParse(url) && new URL(url).origin === "https://billing.stripe.com"),
    })
    .safeParse(await submit(input));
  if (!result.success) unavailable();
  return result.data.url;
}

/** End one plan after a dispute. Builder proves everything from Stripe first. An
 * answer we don't know counts as none. */
export async function endDisputedPlan(input: {
  disputeId: string;
  customerId: string;
  subscriptionId: string;
}) {
  const result = z
    .object({ status: z.enum(DISPUTE_CANCEL_OUTCOMES) })
    .safeParse(await submit({ action: "dispute-cancel", ...input }));
  if (!result.success) unavailable();
  return result.data.status;
}

type TeamStart = {
  attempt: PaymentAttempt;
  requestOrigin: string | null;
  sessionId?: string;
  buyer: { userId: string; customerId: string; organizationId: string } | { email: string };
};

export function teamCheckoutEnabled(env: Record<string, string | undefined> = process.env) {
  return (
    env["EGGHEAD_TEAM_CHECKOUT_ENABLED"] === "1" &&
    productionWriterRequested(env) &&
    subscriptionCheckoutReady(env)
  );
}

// Derive every commercial term from the reserved pin, never from the form.
export function teamCheckoutRequest({ attempt, buyer, sessionId }: TeamStart) {
  const { pin, startedAt } = attempt;
  const quote = checkedTeamQuote(pin.order);
  if (!startedAt || !quote || quote.mode !== "live" || teamOrderKey(quote) !== pin.orderKey)
    unavailable();
  const terms = {
    quote,
    quantity: quote.quantity,
    orderKey: pin.orderKey,
    sessionId,
  };
  if ("userId" in buyer) {
    if (attempt.userId !== buyer.userId) unavailable();
    return {
      ...terms,
      action: "team-checkout" as const,
      userId: buyer.userId,
      customerId: buyer.customerId,
      organizationId: buyer.organizationId,
      attempt: pin.id,
    };
  }
  if (attempt.userId !== null) unavailable();
  return {
    ...terms,
    action: "team-signup-checkout" as const,
    signupIntentId: attempt.intentId,
    attempt: attempt.attempt,
    email: buyer.email,
  };
}

const teamReply = hostedSession.extend({
  customerId: customerReference.shape.id,
  orderKey: z.string(),
});

/** Only for a reserved buyer. The caller records the observation under the
 * same buyer lock before exposing the hosted URL. */
export async function builderTeamCheckout(start: TeamStart) {
  if (!teamCheckoutEnabled()) unavailable();
  membershipCheckoutOrigin(process.env["NEXT_PUBLIC_APP_URL"], start.requestOrigin, "production");
  const input = teamCheckoutRequest(start);
  const { nativeSignupStartAvailable, signupIdentityHmac } =
    await import("../signup/native-signup-runtime");
  if (input.action === "team-signup-checkout") {
    if (
      !nativeSignupStartAvailable(process.env) ||
      (await signupIdentityHmac(input.email)) !== start.attempt.identityHmac
    )
      unavailable();
  }
  const { getActiveMembershipProduct, getMembershipServices } = await import("./catalog");
  const { resolveProPrice } = await import("./volume-price");
  const { findMembershipCustomer, verifyHostedMembershipPrice } = await import("./checkout");
  const { quote } = input;
  const services = getMembershipServices();
  const product = await getActiveMembershipProduct(quote.product);
  const price = product?.prices.find((row) => row.id === quote.localPrice);
  if (!services?.configuration.live || !price) unavailable();
  const volume = await resolveProPrice(services, price, quote.quantity, String(quote.totalCents));
  if (volume.stripePrice.id !== quote.pinnedPrice) unavailable();
  await verifyHostedMembershipPrice({
    services,
    productId: quote.product,
    priceId: price.id,
    volume,
  });
  if (input.action === "team-checkout") {
    const { personalOrgId } = await import("./team-attempt-store");
    const mapping = await findMembershipCustomer(
      services.db,
      input.userId,
      volume.merchantProduct.merchantAccountId,
    );
    if (
      personalOrgId(input.userId) !== input.organizationId ||
      !mapping ||
      mapping.status !== 1 ||
      mapping.userId !== input.userId ||
      mapping.identifier !== input.customerId ||
      mapping.merchantAccountId !== volume.merchantProduct.merchantAccountId
    )
      unavailable();
    const customer = await services.payments.stripe.customers.retrieve(input.customerId);
    if (
      customer.deleted ||
      !customer.livemode ||
      customer.id !== input.customerId ||
      !isMembershipCustomer(customer.metadata, input.userId) ||
      !customer.email ||
      (await signupIdentityHmac(normalizeSuppressionEmail(customer.email))) !==
        start.attempt.identityHmac
    )
      unavailable();
  }
  const { pinTeamExpiry } = await import("./team-attempt-store");
  const { getMembershipDatabase } = await import("./database");
  const expiresAt = await pinTeamExpiry(getMembershipDatabase(), start.attempt, start.sessionId);
  if (!expiresAt) unavailable();
  const request: TeamCheckoutRequest = { ...input, expiresAt };
  const reply = teamReply.safeParse(await submit(request));
  if (
    !reply.success ||
    reply.data.orderKey !== input.orderKey ||
    (input.sessionId && reply.data.id !== input.sessionId) ||
    ("customerId" in input && reply.data.customerId !== input.customerId)
  )
    unavailable();
  const { id, customerId, url, expires_at } = reply.data;
  const raw = await services.payments.stripe.checkout.sessions.retrieve(id, {
    expand: ["line_items"],
  });
  // Only a recorded session can have had a card tried. Its page is handed back.
  const readSession = start.sessionId ? readTriedTeamSession : readTeamSession;
  const row = readSession(raw, request, customerId, volume.stripePrice.product);
  if (
    !row ||
    row.id !== id ||
    row.status !== "open" ||
    row.url !== url ||
    row.expires_at !== expires_at ||
    expires_at <= Math.floor(Date.now() / 1000)
  )
    unavailable();
  const observation: PaymentObservation = {
    attemptId: start.attempt.pin.id,
    orderKey: input.orderKey,
    sessionId: id,
    status: row.status,
    paymentStatus: row.payment_status,
    quantity: input.quantity,
    totalCents: row.amount_total,
    pinnedPrice: quote.pinnedPrice,
    mode: "live",
    currency: row.currency,
    expiresAt: expires_at,
  };
  return { ...reply.data, observation };
}

/** Cleanup uses the writer and signed channel even when sales are paused. */
export async function expireBuilderTeamCheckout(input: TeamExpiryRequest) {
  if (
    (input.action !== "expire-team-checkout" && input.action !== "expire-team-signup-checkout") ||
    !matchesTeamTerms(input)
  )
    unavailable();
  const result = z
    .strictObject({ status: z.enum(["expired", "complete"]) })
    .safeParse(await submit(input));
  if (!result.success) unavailable();
  // Sales and registration can be off. A replacement still needs independent
  // proof that this exact session has settled, using the read-only Stripe key.
  const { getMembershipServices } = await import("./catalog");
  const services = getMembershipServices();
  const product = process.env["EGGHEAD_PRO_PRODUCT"];
  if (!services?.configuration.live || !product) unavailable();
  const raw = await services.payments.stripe.checkout.sessions
    .retrieve(input.sessionId, { expand: ["line_items"] })
    .catch(unavailable);
  const row = readTriedTeamSession(raw, input, input.customerId, product);
  if (!row || row.status !== result.data.status) unavailable();
  // After a declined card, an expired session proves nothing by itself.
  if (row.status === "expired") {
    const billing = await readSessionBilling(services.payments.stripe, row, (error) => {
      if (error instanceof Error && "type" in error && error.type === "StripePermissionError")
        reportSubscriptionAlert("team-web-invoices-forbidden");
    }).catch(unavailable);
    if (!isSessionSettled(billing)) unavailable();
  }
  return result.data.status;
}
