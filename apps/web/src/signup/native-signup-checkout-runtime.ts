import {
  hostedSignupCheckout,
  isSignupGuestCustomer,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import { FixedMessageError } from "../subscriptions/alerts";
import { getActiveMembershipProduct, getMembershipServices } from "../subscriptions/catalog";
import { verifyHostedMembershipPrice } from "../subscriptions/checkout";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import { hasOverlappingBilling } from "../subscriptions/pilot";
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

/** Expire the session an earlier click opened. A completed one means the
 * buyer already paid; never open a second payable session beside an open one.
 */
async function retirePriorSession(stripe: Stripe, sessionId: string) {
  const prior = await stripe.checkout.sessions.retrieve(sessionId);
  if (prior.status === "complete") return "paid";
  if (prior.status !== "open") return "retired";
  const expired = await stripe.checkout.sessions.expire(sessionId);
  return expired.status === "complete" ? "paid" : "retired";
}

/**
 * Open the guest's hosted session with the same price, catalogue and site
 * checks as the signed-in pilot. Local and test-mode Stripe only: a live
 * session waits for the builder's signup-checkout action.
 */
export async function openSignupCheckout(
  claimed: ClaimedSignupCheckout,
  selection: SignupCheckoutSelection,
  services: Services | null = getMembershipServices(),
): Promise<SignupCheckoutOpen> {
  if (!services || services.configuration.live)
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
  if (claimed.openSessionId && (await retirePriorSession(stripe, claimed.openSessionId)) === "paid")
    return { kind: "refused", reason: "already-paid" };
  if (await hasOverlappingBilling(stripe, claimed.emailNormalized))
    return { kind: "refused", reason: "billing-elsewhere" };
  const customerId = await guestCustomer(stripe, claimed);
  const session = await stripe.checkout.sessions.create(
    hostedSignupCheckout({
      signupIntentId: claimed.intentId,
      productId: PRO_PRODUCT,
      priceId: price.id,
      country: selection.country,
      stripePriceId: stripePrice.id,
      customerId,
      origin: selection.origin,
    }),
    { idempotencyKey: signupCheckoutIdempotencyKey(claimed.intentId, claimed.attempt) },
  );
  if (!session.url || session.livemode !== services.configuration.live)
    throw new FixedMessageError("Invalid Stripe checkout session");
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
