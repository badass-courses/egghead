import { isDeepStrictEqual } from "node:util";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { CHECKOUT_SESSION_SECONDS, MIN_STRIPE_SESSION_SECONDS } from "./checkout-session";
import { proInterval, teamCheckoutMetadata } from "./membership-offer";
import type { TeamCheckoutRequest, TeamExpiryRequest } from "./membership-request";
import { checkedTeamQuote, teamOrderKey } from "./team-offer";

// What web pins: one minute for Builder checks and the Stripe round trip.
// Raise it to CHECKOUT_SESSION_SECONDS only once a builder that allows it is live.
export const TEAM_CHECKOUT_TTL_SECONDS = MIN_STRIPE_SESSION_SECONDS + 60;
// The most either app accepts. 15 seconds cover web's clock running ahead.
export const MAX_TEAM_CHECKOUT_TTL_SECONDS = CHECKOUT_SESSION_SECONDS + 15;

type Operation = TeamCheckoutRequest | TeamExpiryRequest;

export function matchesTeamTerms(input: Operation) {
  const quote = checkedTeamQuote(input.quote);
  return (
    !!quote &&
    quote.mode === "live" &&
    quote.quantity === input.quantity &&
    teamOrderKey(quote) === input.orderKey
  );
}

const nullOnly = S.optional(S.Null);
const empty = S.optional(S.NullOr(S.Tuple()));
const noDiscount = {
  discount: nullOnly,
  discounts: empty,
  discount_amounts: empty,
  coupon: nullOnly,
  promotion_code: nullOnly,
  allow_promotion_codes: S.optional(S.NullOr(S.Literal(false))),
};
const amounts = {
  ...noDiscount,
  amount_total: S.Number,
  amount_subtotal: S.Number,
  currency: S.Literal("usd"),
};
const timestamp = S.Number.pipe(S.int(), S.positive());
const line = S.Struct({
  ...amounts,
  amount_discount: S.Literal(0),
  adjustable_quantity: nullOnly,
  quantity: S.Number,
  price: S.Struct({
    id: S.String,
    livemode: S.Literal(true),
    product: S.String,
    type: S.Literal("recurring"),
    billing_scheme: S.Literal("tiered"),
    tiers_mode: S.Literal("volume"),
    unit_amount: S.Null,
    unit_amount_decimal: nullOnly,
    currency: S.Literal("usd"),
    transform_quantity: S.Null,
    recurring: S.Struct({
      interval: S.String,
      interval_count: S.Number,
      usage_type: S.Literal("licensed"),
      trial_period_days: nullOnly,
    }),
  }),
});
const session = S.Struct({
  ...amounts,
  id: S.String.pipe(S.pattern(/^cs_live_[a-zA-Z0-9]+$/)),
  livemode: S.Literal(true),
  mode: S.Literal("subscription"),
  status: S.Literal("open", "expired", "complete"),
  payment_status: S.Literal("unpaid", "paid"),
  payment_intent: nullOnly,
  trial_end: nullOnly,
  trial_period_days: nullOnly,
  subscription: S.optional(S.NullOr(S.String)),
  payment_method_types: S.Tuple(S.Literal("card")),
  total_details: S.Struct({
    amount_discount: S.Literal(0),
    amount_tax: S.Literal(0),
    amount_shipping: S.NullOr(S.Literal(0)),
  }),
  customer: S.String.pipe(S.pattern(/^cus_[a-zA-Z0-9]+$/)),
  client_reference_id: S.String,
  metadata: S.Record({ key: S.String, value: S.String }),
  created: timestamp,
  expires_at: timestamp,
  url: S.NullOr(S.String),
  line_items: S.Struct({ has_more: S.Literal(false), data: S.Tuple(line) }),
});
const decode = S.decodeUnknownOption(session);

/** Like readTeamSession, but also accepts an unpaid session where a card was
 * tried. Stripe then names a subscription on it, even after it expires. That
 * says nothing about whether it can still be paid: before treating one as
 * closed, or opening another, check readSessionBilling. */
export function readTriedTeamSession(
  raw: unknown,
  input: Operation,
  customerId: string,
  product: string,
) {
  const result = decode(raw);
  if (Option.isNone(result)) return null;
  const row = result.value;
  const [item] = row.line_items.data;
  const { recurring } = item.price;
  const { quote } = input;
  if (
    !matchesTeamTerms(input) ||
    (input.sessionId !== undefined && row.id !== input.sessionId) ||
    row.customer !== customerId ||
    row.client_reference_id !== ("userId" in input ? input.userId : input.signupIntentId) ||
    !isDeepStrictEqual(row.metadata, teamCheckoutMetadata(input)) ||
    item.quantity !== quote.quantity ||
    item.price.id !== quote.pinnedPrice ||
    item.price.product !== product ||
    proInterval(recurring.interval, recurring.interval_count) !== quote.interval ||
    ![row.amount_total, row.amount_subtotal, item.amount_total, item.amount_subtotal].every(
      (cents) => cents === quote.totalCents,
    ) ||
    ("expiresAt" in input && row.expires_at !== input.expiresAt) ||
    row.expires_at - row.created < MIN_STRIPE_SESSION_SECONDS ||
    row.expires_at - row.created > MAX_TEAM_CHECKOUT_TTL_SECONDS ||
    (row.url !== null &&
      (!URL.canParse(row.url) || new URL(row.url).origin !== "https://checkout.stripe.com")) ||
    (row.status === "open" && !row.url) ||
    (row.status !== "complete" && row.payment_status !== "unpaid")
  )
    return null;
  return row;
}

/** A Stripe idempotency replay can contain a stale open URL. Both apps
 * check a fresh read before redirecting. Terminal sessions have no URL. */
export function readTeamSession(...args: Parameters<typeof readTriedTeamSession>) {
  const row = readTriedTeamSession(...args);
  return row && row.status !== "complete" && row.subscription ? null : row;
}
