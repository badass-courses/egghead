import {
  hostedSignupCheckout,
  isSignupGuestCustomer,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import {
  checkoutSupportReference,
  FixedMessageError,
  reportSubscriptionAlert,
} from "../subscriptions/alerts";
import { builderSignupCheckout } from "../subscriptions/builder-payments";
import { getActiveMembershipProduct, getMembershipServices } from "../subscriptions/catalog";
import { verifyHostedMembershipPrice } from "../subscriptions/checkout";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import { hasOverlappingBilling } from "../subscriptions/pilot";
import { productionWriterRequested } from "../subscriptions/production";
import { PRO_PRODUCT } from "../subscriptions/public-offer";
import { resolveProPrice } from "../subscriptions/volume-price";
import {
  openSignupSession,
  signupCheckoutIdempotencyKey,
  signupCustomerIdempotencyKey,
  type SignupCheckoutDeps,
  type SignupCheckoutOpen,
  type SignupCheckoutSelection,
  type SignupSessionPorts,
  type SignupStripeSession,
} from "./native-signup-checkout";
import { deferSignupStart } from "./native-signup-defer";
import {
  beginSignupCheckoutAttempt,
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
  body: Omit<SessionBody, "customerId">,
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

type StripeSession = Pick<
  Awaited<ReturnType<Stripe["checkout"]["sessions"]["retrieve"]>>,
  "id" | "url" | "status" | "client_reference_id" | "metadata" | "expires_at" | "livemode"
>;

function readSession(session: StripeSession): SignupStripeSession {
  return {
    id: session.id,
    url: session.url,
    status: session.status,
    clientReferenceId: session.client_reference_id,
    metadataIntentId: session.metadata?.["signup_intent_id"] ?? null,
    expiresAt: session.expires_at,
    livemode: session.livemode,
  };
}

/** Stripe's `created` is its clock, the intent's is ours: list a little wider. */
const LIST_SKEW_SECONDS = 10 * 60;
/** Open sessions in a ten-minute window are far fewer than this. */
const LIST_LIMIT = 1000;

/** Stripe reads for the click, plus this attempt's create. Writes in live
 * mode go through the builder, which holds the write key.
 */
export function signupSessionPorts(
  services: Services,
  body: Omit<SessionBody, "customerId" | "signupIntentId">,
  begin: (claimed: ClaimedSignupCheckout) => Promise<ClaimedSignupCheckout | null>,
): SignupSessionPorts {
  const stripe = services.payments.stripe;
  const live = services.configuration.live;
  return {
    live,
    retrieve: async (sessionId) => readSession(await stripe.checkout.sessions.retrieve(sessionId)),
    findSessions: async (intentId, since) => {
      const listed = await stripe.checkout.sessions
        .list({
          created: { gte: Math.floor(since.getTime() / 1000) - LIST_SKEW_SECONDS },
          limit: 100,
        })
        .autoPagingToArray({ limit: LIST_LIMIT });
      return listed.filter((session) => session.client_reference_id === intentId).map(readSession);
    },
    create: async (claimed) => {
      const order = { ...body, signupIntentId: claimed.intentId };
      const created = live
        ? await openLiveSession(claimed, order)
        : await openLocalSession(stripe, claimed, order);
      return {
        id: created.id,
        url: created.url,
        status: "open",
        clientReferenceId: claimed.intentId,
        metadataIntentId: claimed.intentId,
        expiresAt: created.expires_at,
        livemode: created.livemode,
      };
    },
    billingElsewhere: (emailNormalized) => hasOverlappingBilling(stripe, emailNormalized),
    begin,
    alert: (code, sessionId) =>
      reportSubscriptionAlert(code, { reference: checkoutSupportReference(sessionId) }),
    now: () => new Date(),
  };
}

/**
 * Open the guest's hosted session with the same price, catalogue and site
 * checks as the signed-in pilot, plus its overlapping-billing read. Then the
 * claim decides: open one session for a new attempt, reuse the recorded one,
 * or recover an attempt another click owns (openSignupSession). Live sessions
 * need the production writer and go through the builder.
 */
export async function openSignupCheckout(
  claimed: ClaimedSignupCheckout,
  selection: SignupCheckoutSelection,
  services: Services | null = getMembershipServices(),
  begin: (claimed: ClaimedSignupCheckout) => Promise<ClaimedSignupCheckout | null> = (owner) =>
    beginSignupCheckoutAttempt(getMembershipDatabase(), { claimed: owner, now: new Date() }),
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
  return openSignupSession(
    claimed,
    signupSessionPorts(
      services,
      {
        productId: PRO_PRODUCT,
        priceId: price.id,
        country: selection.country,
        stripePriceId: stripePrice.id,
        origin: selection.origin,
      },
      begin,
    ),
  );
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
