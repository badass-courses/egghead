import {
  hostedSignupCheckout,
  isSignupGuestCustomer,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import { FixedMessageError } from "../subscriptions/alerts";
import { builderSignupCheckout } from "../subscriptions/builder-payments";
import { getActiveMembershipProduct, getMembershipServices } from "../subscriptions/catalog";
import { verifyHostedMembershipPrice } from "../subscriptions/checkout";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import { hasOverlappingBilling } from "../subscriptions/pilot";
import { productionWriterRequested } from "../subscriptions/production";
import { PRO_PRODUCT } from "../subscriptions/public-offer";
import { resolveProPrice } from "../subscriptions/volume-price";
import {
  signupCheckoutIdempotencyKey,
  signupCustomerIdempotencyKey,
  type SignupCheckoutDeps,
  type SignupCheckoutOpen,
  type SignupCheckoutSelection,
} from "./native-signup-checkout";
import { deferSignupStart } from "./native-signup-defer";
import {
  claimSignupCheckoutLink,
  recordSignupCheckoutSession,
  type ClaimedSignupCheckout,
} from "./native-signup-intent-store";
import { runtimeSignupStartDeps } from "./native-signup-runtime";
import { mysqlSignupRouteReaders, resolveSignupRoute } from "./signup-route";

type Services = NonNullable<ReturnType<typeof getMembershipServices>>;
type Stripe = Services["payments"]["stripe"];
type Opened = { id: string; url: string; expires_at: number; livemode: boolean };
type SessionBody = Parameters<typeof hostedSignupCheckout>[0];

/** Reuse this intent's own guest customer, else create it once. Stripe's
 * email list is consistent (search is not); only a customer carrying exactly
 * this intent's guest metadata is ever reused.
 */
async function guestCustomer(stripe: Stripe, claimed: ClaimedSignupCheckout) {
  const page = await stripe.customers.list({ email: claimed.emailNormalized, limit: 25 });
  const own = page.data.find((customer) =>
    isSignupGuestCustomer(customer.metadata, claimed.intentId),
  );
  if (own) return own.id;
  const created = await stripe.customers.create(
    { email: claimed.emailNormalized, metadata: signupGuestCustomerMetadata(claimed.intentId) },
    { idempotencyKey: signupCustomerIdempotencyKey(claimed.intentId) },
  );
  return created.id;
}

/** Test-mode Stripe from this app: expire the intent's earlier open session,
 * then open this attempt's. A completed one means the buyer already paid.
 */
async function openLocalSession(
  stripe: Stripe,
  claimed: ClaimedSignupCheckout,
  body: Omit<SessionBody, "customerId">,
): Promise<Opened | "paid"> {
  if (claimed.openSessionId) {
    const prior = await stripe.checkout.sessions.retrieve(claimed.openSessionId);
    if (prior.status === "complete") return "paid";
    if (prior.status === "open") {
      const expired = await stripe.checkout.sessions.expire(claimed.openSessionId);
      if (expired.status === "complete") return "paid";
    }
  }
  const session = await stripe.checkout.sessions.create(
    hostedSignupCheckout({ ...body, customerId: await guestCustomer(stripe, claimed) }),
    { idempotencyKey: signupCheckoutIdempotencyKey(claimed.intentId, claimed.attempt) },
  );
  if (!session.url) throw new FixedMessageError("Invalid Stripe checkout session");
  return {
    id: session.id,
    url: session.url,
    expires_at: session.expires_at,
    livemode: session.livemode,
  };
}

/** Live Stripe: the builder holds the write key. It re-verifies and expires
 * the earlier session itself before opening this attempt's.
 */
async function openLiveSession(
  claimed: ClaimedSignupCheckout,
  body: Omit<SessionBody, "customerId" | "origin">,
): Promise<Opened | "paid"> {
  const reply = await builderSignupCheckout({
    action: "signup-checkout",
    signupIntentId: claimed.intentId,
    attempt: claimed.attempt,
    email: claimed.emailNormalized,
    priceId: body.priceId,
    country: body.country,
    stripePriceId: body.stripePriceId,
    priorSessionId: claimed.openSessionId,
  });
  return reply.status === "paid" ? "paid" : reply;
}

/**
 * Open the guest's hosted session with the same price, catalogue and site
 * checks as the signed-in pilot, plus its overlapping-billing read. Live
 * sessions need the production writer and go through the builder.
 */
export async function openSignupCheckout(
  claimed: ClaimedSignupCheckout,
  selection: SignupCheckoutSelection,
  services: Services | null = getMembershipServices(),
): Promise<SignupCheckoutOpen> {
  const live = services?.configuration.live ?? false;
  if (!services || (live && !productionWriterRequested()))
    return { kind: "refused", reason: "checkout-closed" };
  const product = await getActiveMembershipProduct(PRO_PRODUCT);
  const price = product?.prices.find((candidate) => candidate.id === selection.priceId);
  if (!price) return { kind: "refused", reason: "invalid-product" };
  const volume = await resolveProPrice(services, price, 1, selection.quotedCents);
  const { stripePrice } = await verifyHostedMembershipPrice({
    services,
    productId: PRO_PRODUCT,
    priceId: price.id,
    volume,
  });
  const stripe = services.payments.stripe;
  // Read first: a completed earlier session is a payment, not overlapping billing.
  if (
    claimed.openSessionId &&
    (await stripe.checkout.sessions.retrieve(claimed.openSessionId)).status === "complete"
  )
    return { kind: "refused", reason: "already-paid" };
  if (await hasOverlappingBilling(stripe, claimed.emailNormalized))
    return { kind: "refused", reason: "billing-elsewhere" };
  const body = {
    signupIntentId: claimed.intentId,
    productId: PRO_PRODUCT,
    priceId: price.id,
    country: selection.country,
    stripePriceId: stripePrice.id,
  };
  const session = live
    ? await openLiveSession(claimed, body)
    : await openLocalSession(stripe, claimed, { ...body, origin: selection.origin });
  if (session === "paid") return { kind: "refused", reason: "already-paid" };
  if (session.livemode !== live) throw new FixedMessageError("Invalid Stripe checkout session");
  return {
    kind: "opened",
    session: { id: session.id, url: session.url, expiresAt: new Date(session.expires_at * 1000) },
  };
}

/** Production wiring: the membership writer's guarded primary pool. */
export function runtimeSignupCheckoutDeps(origin: string): SignupCheckoutDeps {
  const sql = getMembershipSqlClient();
  return {
    claim: (linkToken, now) => claimSignupCheckoutLink(getMembershipDatabase(), { linkToken, now }),
    route: (emailNormalized) =>
      resolveSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(sql)),
    restart: ({ emailNormalized, plan }) =>
      deferSignupStart({ emailNormalized, plan, origin }, runtimeSignupStartDeps),
    open: (claimed, selection) => openSignupCheckout(claimed, selection),
    record: (claimed, session, now) =>
      recordSignupCheckoutSession(getMembershipDatabase(), {
        claimed,
        sessionId: session.id,
        sessionExpiresAt: session.expiresAt,
        now,
      }),
    now: () => new Date(),
  };
}
