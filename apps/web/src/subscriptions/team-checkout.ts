import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { checkedTeamQuote, type TeamQuoteV1 } from "@egghead/core/team-offer";
import { eq } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { organizationMemberships } from "../db/schema";
import { teamSignupInbox } from "../signup/native-signup-intent-store";
import { nativeSignupStartAvailable } from "../signup/native-signup-runtime";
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
import { membershipPortalConfiguration, strictBilling } from "./pilot";
import { getOwnedTeamSubscription } from "./team";
import { safeErrorSummary } from "./alerts";
import { type CheckoutRefusalCause, reportCheckoutRefused } from "./checkout-refusal-log";
import { settleIndividualReservation } from "./individual-settle";
import type { PaymentAttempt } from "./team-attempt";
import {
  advancePaymentAttempt,
  releaseUnpinnedAttempt,
  reservePaymentAttempt,
} from "./team-attempt-store";
import { teamPricing, teamSignIn } from "./team-pricing";
import { resolveProPrice } from "./volume-price";
import { assertTeamWritesAllowed } from "./write-policy";

type Buyer = { user: { id: string; email: string } } | { linkToken: string };
type Services = NonNullable<ReturnType<typeof getMembershipServices>>;
const support = "/checkout/support";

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
  return settlePrevious(services, { kind: "expire", attempt, sessionId }, buyer, requestOrigin);
}

// A changed selection never opens a replacement in the same request. Require
// fresh review (and a fresh single-use link for a guest) after proven expiry.
async function settlePrevious(
  services: Services,
  decision: Extract<Decision, { sessionId: string }>,
  buyer: BuilderBuyer,
  requestOrigin: string | null,
) {
  const { attempt, sessionId } = decision;
  const order = teamCheckoutRequest({ attempt, buyer, sessionId, requestOrigin });
  const prior = await services.payments.stripe.checkout.sessions.retrieve(sessionId);
  if (prior.id !== sessionId || typeof prior.customer !== "string") return null;
  if (decision.kind === "inspect" && prior.status === "open") {
    const { subscription } = prior;
    return { tried: typeof subscription === "string" ? subscription : subscription?.id };
  }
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
  if (!email) return teamPricing(quote) + "&error=expired";
  const refused = user && (await ownerRefusal(user, quote));
  if (refused) return refused;
  const services = getMembershipServices();
  if (!services?.configuration.live) return support;
  const product = await getActiveMembershipProduct(quote.product);
  const price = product?.prices.find((row) => row.id === quote.localPrice);
  if (!price) return teamPricing(quote) + "&error=changed";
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
  let outcome: { url: string; refusal?: TeamRefusal };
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
  if (outcome.refusal) await release(outcome.refusal);
  return outcome.url;
}

export const TEAM_ATTEMPT_RELEASED = "[team] Released a checkout attempt that never reached Stripe";
export const TEAM_ATTEMPT_KEPT = "[team] Kept a refused checkout attempt";
const TEAM_ATTEMPT_RELEASE_FAILED = "[team] Could not release a refused checkout attempt";
type TeamRefusal =
  | "identity"
  | "sign-in"
  | "price-changed"
  | "other-billing"
  | "previous-session"
  | "not-opened"
  | "error";

/** Back to a page of ours, which says why itself. */
const sendBack = (refusal: TeamRefusal, url: string) => ({ url, refusal });
const refuse = (refusal: TeamRefusal, cause: CheckoutRefusalCause) => ({
  url: sendToSupport(cause),
  refusal,
});

/** A team is sold only to someone with no other plan. The log keeps apart someone
 * whose earlier plans are all over: Support sets their team up by hand. */
function refuseBilling(billing: "ended" | "overlap") {
  return refuse("other-billing", billing === "ended" ? "team-earlier-plan" : "team-other-billing");
}

async function continueTeamCheckout(input: {
  decision: Exclude<Awaited<ReturnType<typeof reservePaymentAttempt>>, { kind: "blocked" }>;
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
}): Promise<{ url: string; refusal?: TeamRefusal }> {
  const { decision, user, identity, email, quote, price, services, requestOrigin } = input;
  const db = getMembershipDatabase();
  // Only a successfully reserved buyer may reach provider reads. A fresh
  // identity check also catches an account created after the email was sent.
  const route = await resolveMembershipIdentity(
    { emailNormalized: normalizeSuppressionEmail(email), now: Date.now() },
    mysqlSignupRouteReaders(getMembershipSqlClient()),
  );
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
