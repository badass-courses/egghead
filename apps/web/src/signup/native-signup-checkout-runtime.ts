import { MIN_STRIPE_SESSION_SECONDS } from "@egghead/core/checkout-session";
import { discountKey, readDiscount, type DiscountTerms } from "@egghead/discounts/catalog";
import { matchesDiscountSession } from "@egghead/discounts/stripe";
import { currentSignupDiscount, pinSignupQuote, type SignupQuote } from "./signup-discount";
import {
  checkSignupCustomer,
  hostedSignupCheckout,
  type signupDebitRefusal,
  isSignupGuestCustomer,
  signupGuestCustomerMetadata,
} from "@egghead/core/membership-offer";
import {
  checkoutSupportReference,
  FixedMessageError,
  reportSubscriptionAlert,
  reportSubscriptionWarning,
  safeErrorSummary,
} from "../subscriptions/alerts";
import { reportCheckoutRefused } from "../subscriptions/checkout-refusal-log";
import {
  builderSignupCheckout,
  expireBuilderSignupCheckout,
} from "../subscriptions/builder-payments";
import { getActiveMembershipProduct, getMembershipServices } from "../subscriptions/catalog";
import { verifyHostedMembershipPrice } from "../subscriptions/checkout";
import { getMembershipDatabase, getMembershipSqlClient } from "../subscriptions/database";
import {
  checkoutBilling,
  runtimeLapsedReturnerReaders,
  type LapsedReturnerReaders,
} from "../subscriptions/lapsed-returner";
import { productionWriterRequested } from "../subscriptions/production";
import { PRO_PRODUCT } from "../subscriptions/public-offer";
import { resolveProPrice } from "../subscriptions/volume-price";
import {
  openSignupSession,
  repeatedSignupCheckout,
  within,
  signupCheckoutIdempotencyKey,
  signupCustomerIdempotencyKey,
  type SignupCheckoutDeps,
  type SignupCheckoutOpen,
  type SignupCheckoutSelection,
  type SignupRefused,
  type SignupSessionPorts,
  type SignupStripeSession,
} from "./native-signup-checkout";
import { withLoginOnlyRequestPhase } from "../coursebuilder/login-only-deferred-work";
import { deferSignupStart, sendSignupStartNow } from "./native-signup-defer";
import {
  beginSignupCheckoutAttempt,
  claimSignupCheckoutLink,
  quotedLinkLostOffer,
  takeLinkForReissue,
  currentSignupCheckout,
  pinSignupCheckoutOrder,
  recordSignupCheckoutSession,
  repeatedSignupClick,
  reserveSignupSessionExpiry,
  type ClaimedSignupCheckout,
  type FoundSignupSession,
  type SignupCheckoutOrder,
} from "./native-signup-intent-store";
import { runtimeSignupStartDeps } from "./native-signup-runtime";
import { mysqlSignupRouteReaders, resolveSignupRoute } from "./signup-route";

type Services = NonNullable<ReturnType<typeof getMembershipServices>>;
type Stripe = Services["payments"]["stripe"];
type Opened = { id: string; url: string; livemode: boolean };
type SignupResult = Opened | typeof signupDebitRefusal;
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
): Promise<SignupResult> {
  const customerId = await guestCustomer(stripe, claimed);
  const refusal = checkSignupCustomer(await stripe.customers.retrieve(customerId), {
    id: customerId,
    email: claimed.emailNormalized,
    intentId: claimed.intentId,
    live: false,
  });
  if (refusal) return refusal;
  const session = await stripe.checkout.sessions.create(
    hostedSignupCheckout({ ...body, customerId }),
    { idempotencyKey: signupCheckoutIdempotencyKey(claimed.intentId, claimed.attempt) },
  );
  if (!session.url) throw new FixedMessageError("Invalid Stripe checkout session");
  return { id: session.id, url: session.url, livemode: session.livemode };
}

/** This server's last clock alerts. A bad clock fails every click alike, so
 * each code goes out once in five minutes.
 */
const clockAlerts = new Map<string, number>();
const CLOCK_ALERT_INTERVAL_MS = 5 * 60 * 1000;
function alertClock(code: string, detail: Record<string, number> = {}) {
  const now = performance.now();
  const last = clockAlerts.get(code);
  if (last !== undefined && now - last < CLOCK_ALERT_INTERVAL_MS) return;
  clockAlerts.set(code, now);
  reportSubscriptionAlert(code, detail);
}
/** Synced clocks differ by milliseconds. A minute means this one is broken. */
const BROKEN_CLOCK_SECONDS = 60;

/** Whether a failed create failed because its expiry is now under Stripe's 30
 * minutes, judged by Stripe's own clock: the Date header of one read. The
 * builder's reply never says why, and this web's clock may be the fault. No
 * answer means no, so the first error stands.
 */
async function expiryTooNear(stripe: Stripe, owner: ClaimedSignupCheckout, expiresAt: number) {
  const read = await stripe.customers
    .list({ email: owner.emailNormalized, limit: 1 })
    .catch(() => null);
  if (!read) return false;
  const stripeNow = Math.floor(Date.parse(read.lastResponse?.headers["date"] ?? "") / 1000);
  if (Number.isNaN(stripeNow)) {
    alertClock("signup-stripe-clock-unreadable");
    return false;
  }
  const secondsLeft = expiresAt - stripeNow;
  // Exactly 30 minutes is enough for Stripe.
  if (secondsLeft >= MIN_STRIPE_SESSION_SECONDS) return false;
  const webClockBehindSeconds = stripeNow - Math.floor(Date.now() / 1000);
  const detail = { secondsLeft, webClockBehindSeconds };
  if (webClockBehindSeconds >= BROKEN_CLOCK_SECONDS) alertClock("signup-web-clock-behind", detail);
  else reportSubscriptionAlert("signup-session-expiry-too-near", detail);
  return true;
}

/** Live Stripe: the builder holds the write key and creates both objects. */
function openLiveSession(
  claimed: ClaimedSignupCheckout,
  body: Omit<SessionBody, "customerId">,
): Promise<SignupResult> {
  return builderSignupCheckout({
    ...(body.discount && claimed.quote
      ? {
          discount: {
            selection: claimed.quote.selection,
            key: claimed.quote.key,
            snapshot: body.discount.snapshot,
          },
        }
      : {}),
    expiresAt: body.expiresAt,
    action: "signup-checkout",
    ...(body.returnTo ? { returnTo: body.returnTo } : {}),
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
  | "id"
  | "url"
  | "status"
  | "client_reference_id"
  | "metadata"
  | "subscription"
  | "payment_intent"
  | "expires_at"
  | "amount_total"
  | "livemode"
  | "created"
>;

function readSession(session: StripeSession): SignupStripeSession {
  const stamp = session.metadata?.["egghead_discount"];
  const read = stamp ? readDiscount(stamp, session.created, "checkout") : null;
  const terms = read && matchesDiscountSession(session, read) ? read : null;
  return {
    ...(stamp !== undefined ? { discountKey: terms ? discountKey(terms) : null } : {}),
    ...(terms ? { quote: pinSignupQuote(terms) } : {}),
    id: session.id,
    url: session.url,
    status: session.status,
    clientReferenceId: session.client_reference_id,
    metadataIntentId: session.metadata?.["signup_intent_id"] ?? null,
    metadataPriceId: session.metadata?.["priceId"] ?? null,
    metadataStripePriceId: session.metadata?.["stripePriceId"] ?? null,
    expiresAt: session.expires_at,
    totalCents: session.amount_total,
    paymentStarted: Boolean(session.subscription ?? session.payment_intent),
    livemode: session.livemode,
  };
}

/** The session this attempt's own create made, or null if Stripe has none. A
 * paid session of any attempt comes first: an intent still open has not
 * delivered it, so its buyer must neither pay again nor be forgotten. Two paid
 * ones are both named. The daily job alerts on that; a click would repeat it.
 */
export async function findSignupSession(
  { payments: { stripe }, configuration: { live } }: Services,
  owner: Pick<ClaimedSignupCheckout, "emailNormalized" | "intentId" | "attempt">,
  pinned: SignupCheckoutOrder,
): Promise<FoundSignupSession | null> {
  // Only this intent's guest customers can own its missing session.
  // Never use a partial history or a search result as proof of absence.
  const customers = await stripe.customers.list({ email: owner.emailNormalized, limit: 25 });
  if (customers.has_more) throw new FixedMessageError("Incomplete guest history");
  const guests = customers.data.filter(
    (customer) =>
      customer.livemode === live &&
      customer.email === owner.emailNormalized &&
      isSignupGuestCustomer(customer.metadata, owner.intentId),
  );
  const pages = await Promise.all(
    guests.map((customer) => stripe.checkout.sessions.list({ customer: customer.id, limit: 10 })),
  );
  if (pages.some((page) => page.has_more)) throw new FixedMessageError("Incomplete guest history");
  const sessions = pages
    .flatMap((page) => page.data)
    .filter(
      (session) =>
        session.client_reference_id === owner.intentId &&
        session.metadata?.["signup_intent_id"] === owner.intentId,
    );
  const completed = sessions.filter((session) => session.status === "complete");
  if (completed[0])
    return {
      id: completed[0].id,
      paid: true,
      ...(completed.length > 1 ? { paidTwice: completed.map((session) => session.id) } : {}),
    };
  const matches = sessions.filter((session) => {
    const attempt = session.metadata?.["signup_attempt"];
    // Pre-stamp sessions have no attempt number. Only a still-live session for
    // the pinned offer can be its missing reply. Full price needs this too: a
    // builder that drops the expiry drops the stamp.
    return attempt === undefined
      ? session.status !== "expired" && readSession(session).discountKey === pinned.discountKey
      : attempt === String(owner.attempt);
  });
  if (matches.length > 1) throw new FixedMessageError("Ambiguous guest history");
  return matches[0] ? { id: matches[0].id, paid: false } : null;
}

type ClosableSession = { readonly id: string; readonly status: string | null };
type SessionCloser = {
  readonly checkout: {
    readonly sessions: {
      readonly retrieve: (sessionId: string) => Promise<ClosableSession>;
      readonly expire: (sessionId: string) => Promise<ClosableSession>;
    };
  };
};

/** Close a test-mode session. A buyer who pays between the read and the
 * expire makes Stripe refuse it; read again, and report a finished session's
 * status (PR 172 M1, as the builder's live path does since Sol r4 pay p2).
 */
export async function expireLocalSignupSession(stripe: SessionCloser, sessionId: string) {
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.status === "complete") return "complete";
  if (session.status === "expired") return "expired";
  const closed = await stripe.checkout.sessions.expire(sessionId).catch(async (error: unknown) => {
    const again = await stripe.checkout.sessions.retrieve(sessionId);
    if (again.id === sessionId && (again.status === "complete" || again.status === "expired"))
      return again;
    throw error;
  });
  if (closed.id !== sessionId) throw new FixedMessageError("Invalid Stripe checkout session");
  if (closed.status === "complete") return "complete";
  if (closed.status !== "expired") throw new FixedMessageError("Invalid Stripe checkout session");
  return "expired";
}

/** The intent's attempt rows, on the membership writer. */
export type SignupAttemptStore = Pick<
  SignupSessionPorts,
  "begin" | "reserveExpiry" | "pin" | "record" | "current"
>;

export function runtimeSignupAttemptStore(): SignupAttemptStore {
  const database = getMembershipDatabase();
  return {
    reserveExpiry: (owner, deadline) => reserveSignupSessionExpiry(database, owner, deadline),
    begin: (claimed, condition) =>
      beginSignupCheckoutAttempt(database, { claimed, now: new Date(), condition }),
    pin: (claimed, order) => pinSignupCheckoutOrder(database, { claimed, order, now: new Date() }),
    record: (claimed, session) =>
      recordSignupCheckoutSession(database, {
        claimed,
        sessionId: session.id,
        sessionExpiresAt: session.expiresAt,
        now: new Date(),
      }),
    current: (claimed) => currentSignupCheckout(database, claimed),
  };
}

/** Stripe reads for the click, plus this intent's creates and closes. Writes
 * in live mode go through the builder, which holds the write key.
 */
export function signupSessionPorts(
  services: Services,
  intentId: string,
  origin: string,
  store: SignupAttemptStore,
  terms?: DiscountTerms,
  readers: () => LapsedReturnerReaders = runtimeLapsedReturnerReaders,
  returnTo: string | null = null,
): SignupSessionPorts {
  const stripe = services.payments.stripe;
  const live = services.configuration.live;
  return {
    live,
    retrieve: async (sessionId) => readSession(await stripe.checkout.sessions.retrieve(sessionId)),
    recoverSession: (owner, pinned) => findSignupSession(services, owner, pinned),
    create: async (owner, order, expiresAt) => {
      // Everything here comes from the pinned order and reserved expiry or is
      // fixed, so a replay sends the same request under the same idempotency key.
      // The lesson to go back to is this click's own: the builder sorts out a
      // replay with another one.
      // A full-price replay must omit the new click's discount entirely.
      const offer = order.discountKey ? terms : undefined;
      if (
        order.discountKey &&
        (!offer ||
          order.discountKey !== owner.quote?.key ||
          order.discountKey !== discountKey(offer))
      )
        throw new FixedMessageError("Invalid signup order");
      const body = {
        // Creates from before full price reserved an expiry carried neither.
        ...(expiresAt ? { attempt: owner.attempt, expiresAt } : {}),
        ...(offer ? { discount: { coupon: offer.coupon, snapshot: JSON.stringify(offer) } } : {}),
        productId: PRO_PRODUCT,
        priceId: order.priceId,
        country: order.country,
        stripePriceId: order.stripePriceId,
        origin,
        signupIntentId: owner.intentId,
        ...(returnTo ? { returnTo } : {}),
      };
      try {
        const created = live
          ? await openLiveSession(owner, body)
          : await openLocalSession(stripe, owner, body);
        return "kind" in created ? created : created.id;
      } catch (error) {
        if (expiresAt && (await expiryTooNear(stripe, owner, expiresAt)))
          return { kind: "refused", reason: "checkout-retry" };
        throw error;
      }
    },
    // The close's own result: a buyer who paid meanwhile is `complete` (Sol r3 pay p2).
    expire: async (sessionId) => {
      if (live)
        return expireBuilderSignupCheckout({
          action: "signup-expire",
          signupIntentId: intentId,
          sessionId,
        });
      return expireLocalSignupSession(stripe, sessionId);
    },
    // Ended-only history clears only when routing's checks clear it again here.
    billingElsewhere: async (emailNormalized) => {
      const billing = await checkoutBilling(
        stripe,
        emailNormalized,
        { kind: "guest" },
        { readers },
      );
      if (typeof billing !== "object") return false;
      reportCheckoutRefused("billing-elsewhere", billing.refused);
      return true;
    },
    ...store,
    alert: (code, sessionId) =>
      reportSubscriptionAlert(code, { reference: checkoutSupportReference(sessionId) }),
  };
}

/**
 * What this click buys: the offer, the catalogue, the price on the button and Stripe's
 * price and product, with the same checks as the signed-in pilot. Read only. A refusal
 * says why; a price that no longer matches throws.
 */
async function signupOrder(
  services: Services | null,
  selection: SignupCheckoutSelection,
  quote: SignupQuote | undefined,
): Promise<
  | {
      readonly kind: "order";
      readonly order: SignupCheckoutOrder;
      readonly terms: DiscountTerms | undefined;
    }
  | SignupRefused
> {
  const live = services?.configuration.live ?? false;
  if (!services || (live && !productionWriterRequested()))
    return { kind: "refused", reason: "checkout-closed" };
  const country = quote ? (selection.discountCountry ?? "US") : selection.country;
  if (
    quote &&
    (!(await currentSignupDiscount(quote, selection.plan, country)) ||
      selection.priceId !== PRO_PRODUCT + "-" + quote.interval ||
      selection.quotedCents !== String(quote.total))
  )
    return { kind: "refused", reason: "offer-changed" };
  const product = await getActiveMembershipProduct(PRO_PRODUCT);
  const price = product?.prices.find((candidate) => candidate.id === selection.priceId);
  if (!price) return { kind: "refused", reason: "invalid-product" };
  const volume = await resolveProPrice(
    services,
    price,
    1,
    selection.quotedCents,
    quote ? { country, offer: { selection: quote.selection, key: quote.key } } : undefined,
  );
  const { stripePrice } = await verifyHostedMembershipPrice({
    services,
    productId: PRO_PRODUCT,
    priceId: price.id,
    volume,
  });
  return {
    kind: "order",
    order: {
      priceId: price.id,
      stripePriceId: stripePrice.id,
      country,
      ...(quote ? { discountKey: quote.key } : {}),
    },
    terms: volume.terms,
  };
}

/**
 * Open the guest's hosted session once this click's order holds (signupOrder), with the
 * signed-in pilot's overlapping-billing read. Then the claim decides: open one session
 * for a new attempt, reuse the recorded one, or replay the attempt another click owns
 * (openSignupSession). Live sessions need the production writer and go through the
 * builder.
 */
export async function openSignupCheckout(
  claimed: ClaimedSignupCheckout,
  selection: SignupCheckoutSelection,
  services: Services | null = getMembershipServices(),
  store: SignupAttemptStore = runtimeSignupAttemptStore(),
): Promise<SignupCheckoutOpen> {
  const found = await signupOrder(services, selection, claimed.quote);
  if (found.kind === "refused") return found;
  if (!services) return { kind: "refused", reason: "checkout-closed" };
  return openSignupSession(
    claimed,
    found.order,
    signupSessionPorts(
      services,
      claimed.intentId,
      selection.origin,
      store,
      found.terms,
      undefined,
      selection.returnTo,
    ),
  );
}

/** Production wiring: the membership writer's guarded primary pool. */
export function runtimeSignupCheckoutDeps(origin: string): SignupCheckoutDeps {
  const sql = getMembershipSqlClient();
  return {
    settleTeam: async (linkToken, now) => {
      const services = getMembershipServices();
      // Only live checkout can close a team session through builder.
      if (!services?.configuration.live) return "proceed";
      // Imported here: team checkout already imports this module's neighbours.
      const { settleGuestTeamAttempt } = await import("../subscriptions/team-mirror-settle");
      return settleGuestTeamAttempt(services, linkToken, now);
    },
    claim: (linkToken, now) => claimSignupCheckoutLink(getMembershipDatabase(), { linkToken, now }),
    repeat: async (linkToken, selection, now, route) => {
      const services = getMembershipServices();
      if (!services) return null;
      return repeatedSignupCheckout(selection, {
        live: services.configuration.live,
        click: () => repeatedSignupClick(getMembershipDatabase(), { linkToken, now }),
        // One try each: the next look is the retry.
        retrieve: async (sessionId, limitMs) =>
          readSession(
            await services.payments.stripe.checkout.sessions.retrieve(
              sessionId,
              {},
              { timeout: limitMs, maxNetworkRetries: 0 },
            ),
          ),
        route,
        // An ordinary link's form posts no offer, and the claim dropped the stored one.
        order: async (session, limitMs) => {
          const found = await within(limitMs, signupOrder(services, selection, session.quote));
          return found.kind === "refused" ? found : found.order;
        },
        unread: (error) => {
          const { type, code } = safeErrorSummary(error);
          reportSubscriptionWarning("signup-repeat-unread", { type, code });
        },
        pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        clock: () => performance.now(),
      });
    },
    lostOffer: async (linkToken, now) =>
      typeof linkToken === "string" && quotedLinkLostOffer(getMembershipDatabase(), linkToken, now),
    takeForReissue: (linkToken, now) =>
      takeLinkForReissue(getMembershipDatabase(), { linkToken, now }),
    // This runs before the answer, so it counts and sends on the request's own pool. `async`,
    // because the phase can also throw at once, and the caller only hears of a rejection.
    reissue: async (input) =>
      withLoginOnlyRequestPhase(() =>
        sendSignupStartNow({ ...input, origin }, runtimeSignupStartDeps("request")),
      ),
    route: (emailNormalized) =>
      resolveSignupRoute({ emailNormalized, now: Date.now() }, mysqlSignupRouteReaders(sql)),
    restart: (input) => deferSignupStart({ ...input, origin }, runtimeSignupStartDeps),
    open: (claimed, selection) => openSignupCheckout(claimed, selection),
    now: () => new Date(),
  };
}
