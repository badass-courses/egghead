// Server-only. Quoting and checking an expanded Price never create a checkout.
import { createHash } from "node:crypto";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { matchesProTiers, PRO_PRODUCT, proInterval, proSeatCents } from "./membership-offer";

const cadence = Schema.Literal("monthly", "quarterly", "annual");
const seats = Schema.Number.pipe(Schema.int(), Schema.between(2, 100));
const selection = Schema.Struct({
  interval: cadence,
  quantity: Schema.Union(
    seats,
    Schema.String.pipe(
      Schema.pattern(/^[1-9]\d{0,2}$/),
      Schema.compose(Schema.NumberFromString),
      Schema.compose(seats),
    ),
  ),
});
const context = Schema.Struct({
  mode: Schema.Literal("test", "live"),
  pinnedPrice: Schema.String.pipe(Schema.pattern(/^price_[a-zA-Z0-9]+$/)),
  country: Schema.String.pipe(Schema.pattern(/^[A-Z]{2}$/)),
});
const strict = { onExcessProperty: "error" } as const;
const decodeSelection = Schema.decodeUnknownOption(selection, strict);
const decodeContext = Schema.decodeUnknownOption(context, strict);

/** Pass the original form or query before any get() or object conversion
 * can discard duplicate fields. JSON callers must supply scalar values. */
export function parseTeamSelection(input: unknown) {
  if (input instanceof FormData || input instanceof URLSearchParams) {
    const entries = Array.from(input.entries());
    if (entries.length !== 2) return null;
    input = Object.fromEntries(entries);
  }
  return Option.getOrNull(decodeSelection(input));
}

// This field order is part of the v1 order key. Never spread caller data here.
function canonicalQuote({
  interval,
  quantity,
  mode,
  pinnedPrice,
  country,
}: typeof selection.Type & typeof context.Type) {
  const unitCents = proSeatCents(interval, quantity);
  return Object.freeze({
    version: 1,
    site: "egghead.io",
    mode,
    product: PRO_PRODUCT,
    localPrice: `${PRO_PRODUCT}-${interval}`,
    pinnedPrice,
    interval,
    country,
    currency: "usd",
    quantity,
    unitCents,
    totalCents: unitCents * quantity,
    discount: "none",
  } as const);
}

export type TeamQuoteV1 = ReturnType<typeof canonicalQuote>;

/** Only the interval and seat count come from the buyer. The server supplies
 * the mode, price pin for this interval and country independently. */
export function quoteTeam(input: unknown, server: unknown): TeamQuoteV1 | null {
  const choice = parseTeamSelection(input);
  const facts = decodeContext(server);
  if (!choice || Option.isNone(facts)) return null;
  return canonicalQuote({ ...choice, ...facts.value });
}

const decodeQuote = Schema.decodeUnknownOption(
  Schema.Struct({
    ...context.fields,
    version: Schema.Literal(1),
    site: Schema.Literal("egghead.io"),
    product: Schema.Literal(PRO_PRODUCT),
    localPrice: Schema.String,
    interval: cadence,
    currency: Schema.Literal("usd"),
    quantity: seats,
    unitCents: Schema.Number,
    totalCents: Schema.Number,
    discount: Schema.Literal("none"),
  }),
  strict,
);

export function checkedTeamQuote(input: unknown) {
  const parsed = decodeQuote(input);
  if (Option.isNone(parsed)) return null;
  const value = parsed.value;
  const quote = canonicalQuote(value);
  return value.localPrice === quote.localPrice &&
    value.unitCents === quote.unitCents &&
    value.totalCents === quote.totalCents
    ? quote
    : null;
}

/** A stable comparison key for a current offer. The buyer's stored attempt
 * must bind this key separately before payment. */
export function teamOrderKey(input: unknown): string {
  const quote = checkedTeamQuote(input);
  if (!quote) throw new Error("Invalid team quote");
  return createHash("sha256")
    .update("team-volume-v1:" + JSON.stringify(quote))
    .digest("hex");
}

const decimal = Schema.optional(Schema.NullOr(Schema.String));
const decodePrice = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    product: Schema.NonEmptyString,
    livemode: Schema.Boolean,
    active: Schema.Literal(true),
    type: Schema.Literal("recurring"),
    currency: Schema.Literal("usd"),
    billing_scheme: Schema.Literal("tiered"),
    tiers_mode: Schema.Literal("volume"),
    unit_amount: Schema.Null,
    unit_amount_decimal: Schema.optional(Schema.Null),
    transform_quantity: Schema.Null,
    recurring: Schema.Struct({
      interval: Schema.String,
      interval_count: Schema.Number,
      usage_type: Schema.Literal("licensed"),
      trial_period_days: Schema.optional(Schema.Null),
    }),
    tiers: Schema.Array(
      Schema.Struct({
        up_to: Schema.NullOr(Schema.Number),
        unit_amount: Schema.Number,
        unit_amount_decimal: decimal,
        flat_amount: Schema.optional(Schema.NullOr(Schema.Literal(0))),
        flat_amount_decimal: decimal,
      }),
    ),
  }),
);

/** Check the entire expanded Stripe Price, even tiers outside this order. */
export function matchesTeamVolumePrice(raw: unknown, input: TeamQuoteV1, pinnedProduct: string) {
  const quote = checkedTeamQuote(input);
  const parsed = decodePrice(raw);
  if (!quote || Option.isNone(parsed)) return false;
  const price = parsed.value;
  return (
    price.id === quote.pinnedPrice &&
    price.product === pinnedProduct &&
    price.livemode === (quote.mode === "live") &&
    proInterval(price.recurring.interval, price.recurring.interval_count) === quote.interval &&
    matchesProTiers(quote.interval, price.tiers)
  );
}
