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

/** A new guest customer for this click, never a search or reuse. Retries of
 * the same click get the same customer through Stripe idempotency.
 */
async function guestCustomer(stripe: Stripe, claimed: ClaimedSignupCheckout) {
  const created = await stripe.customers.create(
    { email: claimed.emailNormalized, metadata: signupGuestCustomerMetadata(claimed.intentId) },
    { idempotencyKey: signupCustomerIdempotencyKey(claimed.intentId, claimed.attempt) },
  );
  if (!isSignupGuestCustomer(created.metadata, claimed.intentId))
    throw new FixedMessageError("Invalid Stripe guest customer");
  return created.id;
}

/** Test-mode Stripe from this app. */
async function openLocalSession(
  stripe: Stripe,
  claimed: ClaimedSignupCheckout,
  body: Omit<SessionBody, "customerId">,
): Promise<Opened> {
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

/** Live Stripe: the builder holds the write key and creates both objects. */
function openLiveSession(
  claimed: ClaimedSignupCheckout,
  body: Omit<SessionBody, "customerId" | "origin">,
): Promise<Opened> {
  return builderSignupCheckout({
    action: "signup-checkout",
    signupIntentId: claimed.intentId,
    attempt: claimed.attempt,
    email: claimed.emailNormalized,
    priceId: body.priceId,
    country: body.country,
    stripePriceId: body.stripePriceId,
  });
}

/** The session an earlier click opened for this identity: paid, still open
 * (returned as is, one payable session per identity), or gone.
 */
async function priorSession(stripe: Stripe, claimed: ClaimedSignupCheckout) {
  if (!claimed.openSessionId) return null;
  const prior = await stripe.checkout.sessions.retrieve(claimed.openSessionId);
  if (prior.status === "complete") return "paid" as const;
  if (
    prior.status === "open" &&
    prior.url &&
    prior.metadata?.["signup_intent_id"] === claimed.intentId
  )
    return { id: prior.id, url: prior.url, expires_at: prior.expires_at, livemode: prior.livemode };
  return null;
}

/**
 * Open the guest's hosted session with the same price, catalogue and site
 * checks as the signed-in pilot, plus its overlapping-billing read. An
 * unexpired open session for this identity is returned instead of a new one.
 * Live sessions need the production writer and go through the builder.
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
  const prior = await priorSession(stripe, claimed);
  if (prior === "paid") return { kind: "refused", reason: "already-paid" };
  let session: Opened;
  if (prior) session = prior;
  else {
    if (await hasOverlappingBilling(stripe, claimed.emailNormalized))
      return { kind: "refused", reason: "billing-elsewhere" };
    const body = {
      signupIntentId: claimed.intentId,
      productId: PRO_PRODUCT,
      priceId: price.id,
      country: selection.country,
      stripePriceId: stripePrice.id,
    };
    session = live
      ? await openLiveSession(claimed, body)
      : await openLocalSession(stripe, claimed, { ...body, origin: selection.origin });
  }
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
