import { returnQuery } from "./content-return";
import type { TeamCheckoutRequest, TeamExpiryRequest } from "./membership-request";

// The current public Pro prices, checked against Stripe and /api/pricing.
// Each band sets the price of *every* seat in cents. There is no flat fee.
export const PRO_PRODUCT = "egghead-pro";
export const PRO_BANDS = [4, 9, 29, 49, 79, 99, null] as const;
const rates = {
  annual: [15000, 14200, 13500, 12700, 11200, 9700, 8200],
  quarterly: [7000, 6600, 6300, 5900, 5200, 4500, 3800],
  monthly: [2500, 2300, 2200, 2100, 1800, 1600, 1300],
} as const;
export type ProInterval = keyof typeof rates;

export function proInterval(interval: string, count: number): ProInterval | null {
  if (interval === "year" && count === 1) return "annual";
  if (interval === "month" && count === 3) return "quarterly";
  if (interval === "month" && count === 1) return "monthly";
  return null;
}

export function proSeatCents(interval: ProInterval, seats: number) {
  if (!Number.isInteger(seats) || seats < 1 || seats > 100)
    throw new Error("Invalid membership quantity");
  const band = PRO_BANDS.findIndex((end) => end === null || seats <= end);
  const cents = rates[interval][band];
  if (!cents) throw new Error("No matching Pro price");
  return cents;
}

const exactCents = (value: string | null | undefined, cents: number) =>
  value == null || (value.split(".")[0] === String(cents) && /^\d+(?:\.0+)?$/.test(value));

/** The checkout reader and the service creating the session must agree on
 * every volume band, even while the public pilot offers only one seat.
 */
export function matchesProTiers(
  interval: ProInterval,
  tiers:
    | ReadonlyArray<{
        up_to: number | null;
        unit_amount: number | null;
        unit_amount_decimal?: string | null | undefined;
        flat_amount?: number | null | undefined;
        flat_amount_decimal?: string | null | undefined;
      }>
    | null
    | undefined,
) {
  return (
    tiers?.length === PRO_BANDS.length &&
    tiers.every((tier, index) => {
      const amount = proSeatCents(interval, PRO_BANDS[index] ?? 100);
      return (
        tier.up_to === PRO_BANDS[index] &&
        tier.unit_amount === amount &&
        (tier.flat_amount == null || tier.flat_amount === 0) &&
        exactCents(tier.unit_amount_decimal, amount) &&
        exactCents(tier.flat_amount_decimal, 0)
      );
    })
  );
}

/** Only a new, single-purpose customer can enter the membership portal. */
export function isMembershipCustomer(metadata: Record<string, string>, userId: string) {
  return (
    metadata["userId"] === userId &&
    metadata["site"] === "egghead.io" &&
    !metadata["client_id"] &&
    metadata["egghead_checkout"] === "membership-v1" &&
    metadata["egghead_owner_timeline"] === "cb@0" &&
    metadata["egghead_owner"] === "cb" &&
    metadata["egghead_owner_generation"] === "1"
  );
}

const planQuery = (plan: ProInterval | undefined) => (plan ? `plan=${plan}&` : "");

/** What a pricing address has for a chosen discount. A sale has nothing: pricing finds
 * it by itself. */
export function discountQuery(selection?: string) {
  if (selection === "ppp") return "&ppp=1";
  if (selection?.startsWith("coupon:")) return "&coupon=" + encodeURIComponent(selection.slice(7));
  return "";
}

/** Session metadata key: a lapsed Rails payer's checkout, whose fulfilment
 * must re-run signup routing. Server-set; a customer cannot supply it. */
export const LAPSED_RETURNER_MARK = "egghead_lapsed_returner";

/** The server supplies every reference and sets the same provenance on the
 * session and subscription. A customer cannot supply Stripe metadata.
 */
export function hostedMembershipCheckout({
  userId,
  organizationId,
  productId,
  priceId,
  country,
  token,
  stripePriceId,
  customerId,
  quantity,
  origin,
  live,
  returnTo,
  discount,
  lapsedReturner,
  expiresAt,
  plan,
  chosen,
}: {
  userId: string;
  organizationId: string;
  productId: string;
  priceId: string;
  country: string;
  token: string;
  stripePriceId: string;
  customerId: string;
  quantity: number;
  origin: string;
  live: boolean;
  returnTo?: string | undefined;
  discount?: { coupon: string; snapshot: string };
  /** The start cleared an ended-only Rails history through routing. */
  lapsedReturner?: boolean | undefined;
  /** Unix seconds; omitted, Stripe keeps a session open for 24 hours. */
  expiresAt?: number | undefined;
  /** Stays chosen on pricing when the buyer goes back from Stripe's page. */
  plan?: ProInterval;
  /** So does their coupon or regional price: the discount's selection. */
  chosen?: string | undefined;
}) {
  const suffix = returnQuery(returnTo);
  const metadata = {
    site: "egghead.io",
    country,
    productId,
    priceId,
    userId,
    organizationId,
    bulk: String(quantity > 1),
    // ADR-0001 §11.2. Subscription-mode Checkout rejects payment_intent_data, so
    // the flag goes on the session and the subscription.
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    egghead_checkout_id: token,
    ...(discount ? { egghead_discount: discount.snapshot } : {}),
  };
  return {
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    mode: "subscription" as const,
    payment_method_types: ["card"] satisfies ["card"],
    line_items: [{ price: stripePriceId, quantity }],
    ...(discount ? { discounts: [{ coupon: discount.coupon }] } : {}),
    customer: customerId,
    client_reference_id: userId,
    // The stamp is the session's alone: fulfilment reads it, renewals never.
    metadata: lapsedReturner ? { ...metadata, [LAPSED_RETURNER_MARK]: "1" } : metadata,
    subscription_data: { metadata },
    success_url: `${origin}/thanks/subscription?session_id={CHECKOUT_SESSION_ID}${suffix}`,
    cancel_url: `${origin}/pricing?${live ? "checkout=individual&" : ""}${planQuery(plan)}cancelled=1${discountQuery(chosen)}${suffix}`,
  };
}

export function membershipCustomerMetadata(userId: string) {
  return {
    userId,
    site: "egghead.io",
    egghead_checkout: "membership-v1",
    egghead_owner: "cb",
    egghead_owner_timeline: "cb@0",
    egghead_owner_generation: "1",
  };
}

/** Native signup (CB signup slice 2): a guest buyer has no CB user until paid
 * fulfilment. The intent id is the only reference; never a Rails id, email or
 * email hash. `signup: native` marks the session for the strict guest branch.
 */
export const NATIVE_SIGNUP_MARK = "native";

export function signupGuestCustomerMetadata(signupIntentId: string) {
  return {
    site: "egghead.io",
    egghead_checkout: "membership-v1",
    egghead_owner: "cb",
    egghead_owner_timeline: "cb@0",
    egghead_owner_generation: "1",
    signup: NATIVE_SIGNUP_MARK,
    signup_intent_id: signupIntentId,
  };
}

/** A guest customer this checkout created: CB-owned, single purpose, bound to
 * exactly this intent and never to a user.
 */
export function isSignupGuestCustomer(metadata: Record<string, string>, signupIntentId: string) {
  return (
    !metadata["userId"] &&
    !metadata["client_id"] &&
    metadata["site"] === "egghead.io" &&
    metadata["egghead_checkout"] === "membership-v1" &&
    metadata["egghead_owner"] === "cb" &&
    metadata["egghead_owner_timeline"] === "cb@0" &&
    metadata["egghead_owner_generation"] === "1" &&
    metadata["signup"] === NATIVE_SIGNUP_MARK &&
    metadata["signup_intent_id"] === signupIntentId
  );
}

export const signupDebitRefusal = { kind: "refused", reason: "debit-balance" } as const;

/** A retried customer create can replay a stale balance. Check the current
 * Stripe customer before opening Checkout, which adds debt to invoice one.
 */
export function checkSignupCustomer(
  customer:
    | {
        id: string;
        email: string | null;
        metadata: Record<string, string>;
        livemode: boolean;
        balance: number;
        deleted?: void;
      }
    | { deleted: true },
  expected: { id: string; email: string; intentId: string; live: boolean },
) {
  if (
    customer.deleted ||
    customer.id !== expected.id ||
    customer.livemode !== expected.live ||
    customer.email !== expected.email ||
    !isSignupGuestCustomer(customer.metadata, expected.intentId) ||
    !Number.isSafeInteger(customer.balance)
  )
    throw new Error("Invalid Stripe guest customer");
  return customer.balance > 0 ? signupDebitRefusal : null;
}

/** The guest twin of hostedMembershipCheckout: the same mode, card-only
 * payment, single seat and provenance, with the intent in place of a user and
 * organization. The email is fixed by the customer the server created.
 */
export function hostedSignupCheckout({
  discount,
  expiresAt,
  attempt,
  signupIntentId,
  productId,
  priceId,
  country,
  stripePriceId,
  customerId,
  origin,
  returnTo,
  plan,
  chosen,
}: {
  signupIntentId: string;
  productId: string;
  priceId: string;
  country: string;
  stripePriceId: string;
  customerId: string;
  origin: string;
  expiresAt?: number | undefined;
  attempt?: number;
  discount?: { coupon: string; snapshot: string };
  /** The lesson or course they came from, in both addresses. Our own records don't have it. */
  returnTo?: string | undefined;
  /** Both as in hostedMembershipCheckout. */
  plan?: ProInterval;
  chosen?: string | undefined;
}) {
  const suffix = returnQuery(returnTo);
  const metadata = {
    site: "egghead.io",
    country,
    productId,
    priceId,
    // The exact Stripe Price, so a reused session is checked against it (Sol r3 pay p3).
    stripePriceId,
    bulk: "false",
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    egghead_checkout_id: signupIntentId,
    signup: NATIVE_SIGNUP_MARK,
    signup_intent_id: signupIntentId,
    ...(attempt ? { signup_attempt: String(attempt) } : {}),
    ...(discount ? { egghead_discount: discount.snapshot } : {}),
  };
  return {
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    ...(discount ? { discounts: [{ coupon: discount.coupon }] } : {}),
    mode: "subscription" as const,
    payment_method_types: ["card"] satisfies ["card"],
    line_items: [{ price: stripePriceId, quantity: 1 }],
    customer: customerId,
    client_reference_id: signupIntentId,
    metadata,
    subscription_data: { metadata },
    success_url: `${origin}/signup/thanks?session_id={CHECKOUT_SESSION_ID}${suffix}`,
    cancel_url: `${origin}/pricing?checkout=individual&${planQuery(plan)}cancelled=1${discountQuery(chosen)}${suffix}`,
  };
}

export const MEMBERSHIP_ORIGIN = "https://egghead-web.vercel.app";
export const MEMBERSHIP_APEX = "https://egghead.io";
export const PORTAL_LABEL = "egghead-individual-v1";

/** Exact server configuration only. Each domain has its own non-default
 * portal so setup and rollback never rewrite the other domain's profile.
 */
export function membershipDestination(origin: string | undefined) {
  if (origin !== MEMBERSHIP_ORIGIN && origin !== MEMBERSHIP_APEX) return null;
  return {
    origin,
    profile: origin + "/profile",
    portalLabel: origin === MEMBERSHIP_APEX ? "egghead-individual-apex-v1" : PORTAL_LABEL,
    /** The separate cancel-only profile: cancels immediately, nothing else. */
    cancelPortalLabel:
      origin === MEMBERSHIP_APEX
        ? "egghead-individual-apex-cancel-v1"
        : "egghead-individual-cancel-v1",
    /** Manage without Stripe's own cancel, for a plan whose payment failed. */
    pastDuePortalLabel:
      origin === MEMBERSHIP_APEX
        ? "egghead-individual-apex-past-due-v1"
        : "egghead-individual-past-due-v1",
    /** Past invoices on both Manage profiles: required on for the apex, off elsewhere.
     * The cancel-only profile never shows them. */
    portalInvoices: origin === MEMBERSHIP_APEX,
  } as const;
}

export type MembershipDestination = NonNullable<ReturnType<typeof membershipDestination>>;

/** The attempt or intent identifies the buyer. The quote identifies the exact
 * offer. Never add extra stamps here without updating the strict paid reader. */
export function teamCheckoutMetadata(input: TeamCheckoutRequest | TeamExpiryRequest) {
  const { quote } = input;
  const actor: Record<string, string> =
    "signupIntentId" in input
      ? {
          signup: NATIVE_SIGNUP_MARK,
          signup_intent_id: input.signupIntentId,
          egghead_checkout_id: input.signupIntentId,
        }
      : {
          userId: input.userId,
          organizationId: input.organizationId,
          egghead_checkout_id: input.attempt,
        };
  return {
    site: quote.site,
    country: quote.country,
    productId: quote.product,
    priceId: quote.localPrice,
    stripePriceId: quote.pinnedPrice,
    bulk: "true",
    egghead_owner: "cb",
    egghead_checkout: "membership-v1",
    egghead_team: "team-volume-v1",
    quantity: String(quote.quantity),
    orderKey: input.orderKey,
    ...actor,
  };
}

export function hostedTeamCheckout(
  input: TeamCheckoutRequest,
  customerId: string,
  origin: MembershipDestination["origin"] = MEMBERSHIP_ORIGIN,
) {
  const metadata = teamCheckoutMetadata(input);
  const guest = input.action === "team-signup-checkout";
  const thanks = guest ? "/signup/thanks" : "/thanks/subscription";
  const { interval, quantity, pinnedPrice } = input.quote;
  return {
    mode: "subscription" as const,
    payment_method_types: ["card"] satisfies ["card"],
    line_items: [{ price: pinnedPrice, quantity }],
    customer: customerId,
    client_reference_id: guest ? input.signupIntentId : input.userId,
    expires_at: input.expiresAt,
    metadata,
    subscription_data: { metadata },
    success_url: origin + thanks + "?session_id={CHECKOUT_SESSION_ID}",
    cancel_url:
      origin + `/pricing?checkout=team&interval=${interval}&quantity=${quantity}&cancelled=1`,
    expand: ["line_items"],
  };
}
