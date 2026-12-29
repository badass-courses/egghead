import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { checkedTeamQuote, teamOrderKey, type TeamQuoteV1 } from "@egghead/core/team-offer";
import { eq } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { organizationMemberships } from "../db/schema";
import {
  REPEAT_LOOK_MS,
  REPEAT_ORDER_MS,
  REPEAT_READ_MS,
  REPEAT_WAIT_MS,
  within,
} from "../signup/native-signup-checkout";
import { teamSignupInbox } from "../signup/native-signup-intent-store";
import { nativeSignupStartAvailable, signupIdentityHmac } from "../signup/native-signup-runtime";
import { mysqlSignupRouteReaders, resolveMembershipIdentity } from "../signup/signup-route";
import {
  builderTeamCheckout,
  expireBuilderTeamCheckout,
  teamCheckoutEnabled,
  teamCheckoutRequest,
} from "./builder-payments";
import { getActiveMembershipProduct, getMembershipServices } from "./catalog";
import {
  findMembershipCustomer,
  membershipBuyerRefusal,
  membershipCheckoutCustomer,
  verifyHostedMembershipPrice,
} from "./checkout";
import { membershipCheckoutOrigin } from "./configuration";
import { getMembershipDatabase, getMembershipSqlClient } from "./database";
import { ensurePersonalOrganization } from "./personal-organization";
import { EndedPlanUnreadError, membershipPortalConfiguration, strictBilling } from "./pilot";
import { getOwnedTeamSubscription } from "./team";
import { reportSubscriptionWarning, safeErrorSummary } from "./alerts";
import { type CheckoutRefusalCause, reportCheckoutRefused } from "./checkout-refusal-log";
import { settleIndividualReservation } from "./individual-settle";
import type { PaymentAttempt } from "./team-attempt";
import {
  advancePaymentAttempt,
  releaseUnpinnedAttempt,
  repeatedTeamClick,
  reservePaymentAttempt,
} from "./team-attempt-store";
import { teamPricing, teamSignIn } from "./team-pricing";
import { resolveProPrice } from "./volume-price";
import { assertTeamWritesAllowed } from "./write-policy";

type Buyer = { user: { id: string; email: string } } | { linkToken: string };
type Services = NonNullable<ReturnType<typeof getMembershipServices>>;
const support = "/checkout/support";
/** Says that no payment is needed. */
const paidPage = "/signup/thanks";

/** Where a buyer our checks turn away goes. The log names the rule, once per click. */
function sendToSupport(cause: CheckoutRefusalCause) {
  reportCheckoutRefused("contact-support", cause);
  return support;
}

/** Where this buyer goes instead of checkout, or null when they may buy a team. */
async function ownerRefusal(user: { id: string; email: string }, quote: TeamQuoteV1) {
  const refusal = await membershipBuyerRefusal(user);
  if (refusal?.reason === "billing-elsewhere" || refusal?.reason === "checkout-retry")
    return teamPricing(quote) + "&error=" + refusal.reason;
  // The refusal has logged its own cause.
  if (refusal) return support;
  if (await getOwnedTeamSubscription(user.id)) return sendToSupport("team-owner");
  const memberships = await getEggheadDatabase()
    .select({ fields: organizationMemberships.fields })
    .from(organizationMemberships)
    .where(eq(organizationMemberships.userId, user.id))
    .limit(101);
  return memberships.length > 100 ||
    memberships.some((row) => row.fields?.["hasAccountOwnerRole"] === true)
    ? sendToSupport("team-owner")
    : null;
}

type Decision = Awaited<ReturnType<typeof reservePaymentAttempt>>;
/** An earlier page: hand it back, close it for other seats, or a repeated click, which
 * may only hand it back. */
type Earlier =
  | Extract<Decision, { sessionId: string }>
  | { kind: "repeat"; attempt: PaymentAttempt; sessionId: string };
type BuilderBuyer = Parameters<typeof builderTeamCheckout>[0]["buyer"];

/** Builder closed the session, but recording its expiry failed. */
export class TeamExpiryRecordError extends Error {
  constructor(cause: unknown) {
    super("Team checkout expiry not recorded", { cause });
    this.name = "TeamExpiryRecordError";
  }
}

/** Close a team attempt's recorded session through builder and record the
 * expiry, which drops the organization's mirror. `pay_expired` on success. */
export async function closeTeamAttempt(
  services: Services,
  attempt: PaymentAttempt,
  sessionId: string,
  buyer: BuilderBuyer,
  requestOrigin: string | null,
) {
  const prior = await services.payments.stripe.checkout.sessions.retrieve(sessionId);
  return closePrevious(attempt, prior, sessionId, buyer, requestOrigin);
}

type PriorSession = Awaited<
  ReturnType<Services["payments"]["stripe"]["checkout"]["sessions"]["retrieve"]>
>;

/** Stripe has this guest's payment for this very order. Delivery may still be on its
 * way: `native-signup.team-sessions.paid-undelivered` finds one that never comes. */
function guestPaid(session: PriorSession, attempt: PaymentAttempt) {
  return (
    attempt.userId === null &&
    session.client_reference_id === attempt.intentId &&
    session.status === "complete" &&
    session.payment_status === "paid"
  );
}

// A changed selection never opens a replacement in the same request. Require
// fresh review (and a fresh single-use link for a guest) after proven expiry.
async function settlePrevious(
  services: Services,
  decision: Earlier,
  buyer: BuilderBuyer,
  requestOrigin: string | null,
) {
  const { attempt, sessionId } = decision;
  const prior = await services.payments.stripe.checkout.sessions.retrieve(sessionId);
  if (decision.kind !== "expire" && prior.status === "open") {
    if (prior.id !== sessionId || typeof prior.customer !== "string") return null;
    const { subscription } = prior;
    return { tried: typeof subscription === "string" ? subscription : subscription?.id };
  }
  if (guestPaid(prior, attempt)) return "paid";
  // Before anything is closed: a repeat closes and records nothing.
  if (decision.kind === "repeat") return prior.status === "expired" ? "pay_expired" : null;
  return closePrevious(attempt, prior, sessionId, buyer, requestOrigin);
}

/** Close this page through builder and record it. Null if it isn't closed now. */
async function closePrevious(
  attempt: PaymentAttempt,
  prior: PriorSession,
  sessionId: string,
  buyer: BuilderBuyer,
  requestOrigin: string | null,
) {
  const order = teamCheckoutRequest({ attempt, buyer, sessionId, requestOrigin });
  if (prior.id !== sessionId || typeof prior.customer !== "string") return null;
  const { quote, quantity, orderKey } = order;
  const terms = { quote, quantity, orderKey, sessionId };
  const status = await expireBuilderTeamCheckout(
    order.action === "team-checkout"
      ? {
          ...terms,
          action: "expire-team-checkout",
          userId: order.userId,
          organizationId: order.organizationId,
          customerId: order.customerId,
          attempt: order.attempt,
        }
      : {
          ...terms,
          action: "expire-team-signup-checkout",
          signupIntentId: order.signupIntentId,
          customerId: prior.customer,
        },
  );
  if (status !== "expired") return null;
  return advancePaymentAttempt(
    getMembershipDatabase(),
    attempt,
    {
      kind: "readback",
      session: {
        attemptId: attempt.pin.id,
        orderKey,
        sessionId,
        status,
        paymentStatus: "unpaid",
        quantity,
        totalCents: quote.totalCents,
        pinnedPrice: quote.pinnedPrice,
        mode: quote.mode,
        currency: quote.currency,
      },
    },
    new Date(),
  ).catch((cause: unknown) => {
    throw new TeamExpiryRecordError(cause);
  });
}

/** What sells this quote now, or where the buyer goes when nothing does. */
async function teamCatalogue(quote: TeamQuoteV1) {
  const services = getMembershipServices();
  if (!services?.configuration.live) return support;
  const product = await getActiveMembershipProduct(quote.product);
  const price = product?.prices.find((row) => row.id === quote.localPrice);
  return price ? { services, price } : teamPricing(quote) + "&error=changed";
}

/**
 * A guest's click whose link is already spent. If the same click spent it moments ago
 * (repeatedTeamClick), this leads where that one does, and otherwise it is null. It
 * reserves, opens and closes nothing:
 * - the order is paid, for these seats or others: the thanks page;
 * - its page has closed: review the team plan again;
 * - its page is open for these seats: the first click's own checks once more, then that
 *   page. The row may have no address left, so the address is the one on the page's
 *   customer, and it must be this buyer's. If a check refuses, Stripe is asked once more
 *   whether they paid meanwhile;
 * - the first click is still at work, or a read failed: look again for up to eight
 *   seconds in all, then `checkout-retry`. The team page then asks for their email again, and
 *   a new link leads to the same page.
 */
async function repeatedTeamCheckout(
  linkToken: string,
  quote: TeamQuoteV1,
  requestOrigin: string | null,
): Promise<string | null> {
  const db = getMembershipDatabase();
  const arrived = new Date();
  const deadline = performance.now() + REPEAT_WAIT_MS;
  const left = () => deadline - performance.now();
  const limit = (most: number) => Math.max(1, Math.min(most, Math.floor(left())));
  // One try each: the next look is the retry.
  const read = () => ({ timeout: limit(REPEAT_READ_MS), maxNetworkRetries: 0 });
  const closed = { url: teamPricing(quote) + "&expired=1" };
  const paid = { url: paidPage };
  // Our database gets all the time that is left. A shorter limit would start a second
  // read beside one that still waits, and use up the connections.
  const reply = <Result>(work: Promise<Result>) => within(limit(REPEAT_WAIT_MS), work);
  /** The rule behind a refusal, until Stripe says that they didn't pay meanwhile. */
  let unsettled: CheckoutRefusalCause | undefined;
  /** Where this ends as things are now (null: a used link), or `wait`. */
  const seen = async (): Promise<{ url: string } | "wait" | null> => {
    const click = await reply(repeatedTeamClick(db, { linkToken, now: arrived }));
    if (!click) return null;
    if (click.state === "paid") return paid;
    if (click.state === "closed") return closed;
    // An order for other seats blocked that click, and blocks this one.
    if (click.state === "opening") return click.orderKey === teamOrderKey(quote) ? "wait" : null;
    const services = getMembershipServices();
    if (!services?.configuration.live) return { url: support };
    const { attempt, sessionId } = click;
    const { stripe } = services.payments;
    const session = await stripe.checkout.sessions.retrieve(sessionId, {}, read());
    if (guestPaid(session, attempt)) return paid;
    if (session.status === "expired") return closed;
    // The first click is closing this page for other seats.
    if (session.status === "open" && attempt.pin.orderKey !== teamOrderKey(quote)) return "wait";
    const catalogue = await reply(teamCatalogue(quote));
    if (typeof catalogue === "string") return { url: catalogue };
    const { customer } = session;
    const buyer =
      typeof customer === "string" ? await stripe.customers.retrieve(customer, {}, read()) : null;
    const email = buyer && !buyer.deleted ? buyer.email : null;
    if (
      !email ||
      (await signupIdentityHmac(normalizeSuppressionEmail(email))) !== attempt.identityHmac
    )
      return null;
    const outcome = await within(
      limit(REPEAT_ORDER_MS),
      continueTeamCheckout({
        ...catalogue,
        decision: { kind: "repeat", attempt, sessionId },
        user: null,
        identity: { kind: "guest", linkToken },
        email,
        quote,
        requestOrigin,
      }),
    );
    if (!outcome.refusal) return outcome;
    unsettled = outcome.cause;
    // Paid while it was checked: their new plan can be what the check refused.
    const now = await stripe.checkout.sessions.retrieve(sessionId, {}, read());
    if (guestPaid(now, attempt)) return paid;
    if (outcome.cause) reportCheckoutRefused("contact-support", outcome.cause);
    return outcome;
  };
  const look = async (failure: unknown = null): Promise<string | null> => {
    let failed = failure;
    const found = await seen().catch((error: unknown) => {
      failed = error;
      return "wait" as const;
    });
    if (found !== "wait") return found && found.url;
    if (left() >= 2 * REPEAT_LOOK_MS) {
      await new Promise((resolve) => setTimeout(resolve, REPEAT_LOOK_MS));
      return look(failed);
    }
    if (failed) {
      const { type, code } = safeErrorSummary(failed);
      reportSubscriptionWarning("team-repeat-unread", { type, code });
      if (unsettled) reportCheckoutRefused("checkout-retry", unsettled);
    }
    return teamPricing(quote) + "&error=checkout-retry";
  };
  return look();
}

export async function openTeamCheckout(input: {
  buyer: Buyer;
  quote: TeamQuoteV1;
  requestOrigin: string | null;
}) {
  const { buyer, requestOrigin } = input;
  const quote = checkedTeamQuote(input.quote);
  if (!quote || !teamCheckoutEnabled() || quote.mode !== "live") return support;
  membershipCheckoutOrigin(process.env["NEXT_PUBLIC_APP_URL"], requestOrigin, "production");
  // The sales switch cannot authorize team writes or release the roster gate.
  assertTeamWritesAllowed();
  const db = getMembershipDatabase();
  const user = "user" in buyer ? buyer.user : null;
  if (!user && !nativeSignupStartAvailable(process.env)) return support;
  const email =
    "user" in buyer ? buyer.user.email : await teamSignupInbox(db, buyer.linkToken, new Date());
  const repeated = async () =>
    "linkToken" in buyer ? repeatedTeamCheckout(buyer.linkToken, quote, requestOrigin) : null;
  if (!email) return (await repeated()) ?? teamPricing(quote) + "&error=expired";
  const refused = user && (await ownerRefusal(user, quote));
  if (refused) return refused;
  const catalogue = await teamCatalogue(quote);
  if (typeof catalogue === "string") return catalogue;
  const { services, price } = catalogue;
  const identity =
    "linkToken" in buyer
      ? { kind: "guest" as const, linkToken: buyer.linkToken }
      : {
          kind: "signed" as const,
          userId: buyer.user.id,
          organizationId: (await ensurePersonalOrganization(buyer.user)).organization.id,
        };
  // An old individual checkout holds the personal organization. Settle it from
  // Stripe first, so a finished or abandoned one does not block a team.
  if (identity.kind === "signed") {
    const settled = await settleIndividualReservation(services, identity);
    if (settled === "pending") return teamPricing(quote) + "&error=checkout-pending";
    if (settled === "support") return sendToSupport("team-earlier-checkout");
  }
  const decision = await reservePaymentAttempt(db, {
    buyer: identity,
    email,
    order: { kind: "team", quote },
    now: new Date(),
  });
  if (decision.kind === "link-unusable")
    return (await repeated()) ?? sendToSupport("team-attempt-blocked");
  if (decision.kind === "blocked") return sendToSupport("team-attempt-blocked");
  // A refusal from here on must not strand the attempt it just reserved. Only an
  // attempt that never pinned its Stripe expiry is given back.
  const release = async (reason: TeamRefusal) => {
    try {
      const result = await releaseUnpinnedAttempt(db, decision.attempt);
      if (result === "released") console.warn(TEAM_ATTEMPT_RELEASED, { reason });
      // Past the pin, or another tab released it first: normal. Anything else
      // may leave the buyer blocked.
      else if (result !== "pinned" && result !== "already-released")
        console.warn(TEAM_ATTEMPT_KEPT, { reason, kept: result });
    } catch (error) {
      console.warn(TEAM_ATTEMPT_RELEASE_FAILED, { reason, error: safeErrorSummary(error) });
    }
  };
  let outcome: TeamOutcome;
  try {
    outcome = await continueTeamCheckout({
      decision,
      user,
      identity,
      email,
      quote,
      price,
      services,
      requestOrigin,
    });
  } catch (error) {
    await release("error");
    throw error;
  }
  if (outcome.cause) reportCheckoutRefused("contact-support", outcome.cause);
  if (outcome.refusal) await release(outcome.refusal);
  return outcome.url;
}

export const TEAM_ATTEMPT_RELEASED = "[team] Released a checkout attempt that never reached Stripe";
export const TEAM_ATTEMPT_KEPT = "[team] Kept a refused checkout attempt";
const TEAM_ATTEMPT_RELEASE_FAILED = "[team] Could not release a refused checkout attempt";
type TeamRefusal =
  | "identity"
  | "old-plan-unread"
  | "sign-in"
  | "price-changed"
  | "other-billing"
  | "previous-session"
  | "not-opened"
  | "error";

/** `cause` is for the log, which the caller writes: a repeat may find they paid. */
type TeamOutcome = { url: string; refusal?: TeamRefusal; cause?: CheckoutRefusalCause };

/** Back to a page of ours, which says why itself. */
const sendBack = (refusal: TeamRefusal, url: string): TeamOutcome => ({ url, refusal });
const refuse = (refusal: TeamRefusal, cause: CheckoutRefusalCause): TeamOutcome => ({
  url: support,
  refusal,
  cause,
});

/** A team is sold only to someone with no other plan. The log keeps apart someone
 * whose earlier plans are all over: Support sets their team up by hand. */
function refuseBilling(billing: "ended" | "overlap") {
  return refuse("other-billing", billing === "ended" ? "team-earlier-plan" : "team-other-billing");
}

async function continueTeamCheckout(input: {
  decision: Exclude<Decision, { kind: "blocked" | "link-unusable" }> | Earlier;
  user: { id: string; email: string } | null;
  identity:
    | { kind: "guest"; linkToken: string }
    | { kind: "signed"; userId: string; organizationId: string };
  email: string;
  quote: TeamQuoteV1;
  price: NonNullable<
    NonNullable<Awaited<ReturnType<typeof getActiveMembershipProduct>>>["prices"][number]
  >;
  services: NonNullable<ReturnType<typeof getMembershipServices>>;
  requestOrigin: string | null;
}): Promise<TeamOutcome> {
  const { decision, user, identity, email, quote, price, services, requestOrigin } = input;
  const db = getMembershipDatabase();
  // Only a successfully reserved buyer may reach provider reads. A fresh
  // identity check also catches an account created after the email was sent.
  const route = await resolveMembershipIdentity(
    { emailNormalized: normalizeSuppressionEmail(email), now: Date.now() },
    mysqlSignupRouteReaders(getMembershipSqlClient()),
  ).catch((error: unknown) => {
    // Whether they still have an old plan couldn't be read, which has been logged. A
    // repeated click looks again by itself.
    if (error instanceof EndedPlanUnreadError && decision.kind !== "repeat") return null;
    throw error;
  });
  if (!route) return sendBack("old-plan-unread", teamPricing(quote) + "&error=checkout-retry");
  if (route.kind === "rails" || (user && route.kind !== "existing_cb_account"))
    return refuse("identity", route.kind === "rails" ? route.reason : "team-identity");
  if (!user && route.kind === "existing_cb_account") return sendBack("sign-in", teamSignIn(quote));
  const volume = await resolveProPrice(services, price, quote.quantity, String(quote.totalCents));
  if (volume.stripePrice.id !== quote.pinnedPrice)
    return sendBack("price-changed", teamPricing(quote) + "&error=changed");
  await verifyHostedMembershipPrice({
    services,
    productId: quote.product,
    priceId: quote.localPrice,
    volume,
  });
  const stripe = services.payments.stripe;
  const mapping = user
    ? await findMembershipCustomer(services.db, user.id, volume.merchantProduct.merchantAccountId)
    : null;
  const resuming = "sessionId" in decision;
  const owner = user ? { userId: user.id } : undefined;
  const billing = resuming
    ? "none"
    : await strictBilling(stripe, email, mapping?.identifier, undefined, undefined, owner);
  if (billing !== "none") return refuseBilling(billing);
  await membershipPortalConfiguration(stripe);
  const actor =
    user && identity.kind === "signed"
      ? {
          userId: user.id,
          organizationId: identity.organizationId,
          customerId: await membershipCheckoutCustomer(
            services,
            user,
            volume.merchantProduct.merchantAccountId,
          ),
        }
      : { email };
  if (resuming) {
    const result = await settlePrevious(services, decision, actor, requestOrigin);
    if (result === "pay_expired") return { url: teamPricing(quote) + "&expired=1" };
    if (result === "paid") return { url: paidPage };
    if (!result || typeof result === "string")
      return refuse("previous-session", "team-previous-session");
    // Only now, because a card declined on this session leaves an unfinished
    // subscription, which would otherwise count as other billing.
    const other = await strictBilling(
      stripe,
      email,
      mapping?.identifier,
      undefined,
      result.tried,
      owner,
    );
    if (other !== "none") return refuseBilling(other);
  }
  const opened = await builderTeamCheckout({
    attempt: decision.attempt,
    buyer: actor,
    requestOrigin,
    ...("sessionId" in decision ? { sessionId: decision.sessionId } : {}),
  });
  const state = await advancePaymentAttempt(
    db,
    decision.attempt,
    { kind: "readback", session: opened.observation },
    new Date(),
  );
  return state === "pay_open" && teamCheckoutEnabled()
    ? { url: opened.url }
    : refuse("not-opened", "team-not-opened");
}
