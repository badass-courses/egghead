import { createHash } from "node:crypto";
import { PRO_PRODUCT, type ProInterval } from "@egghead/core/membership-offer";
import { z } from "zod";
import { quoteMembership } from "./policy";

export const proIntervals = ["monthly", "quarterly", "annual"] as const;
export const durationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("once") }),
  z.strictObject({ kind: z.literal("forever") }),
  z.strictObject({ kind: z.literal("repeating"), months: z.int().positive() }),
]);
export const discountSelection = z.string().regex(/^(?:coupon:[A-Za-z0-9_-]{1,64}|ppp|sale)$/);
const row = z.strictObject({
  selection: discountSelection,
  interval: z.enum(proIntervals),
  coupon: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  expiresAt: z.int().positive().nullable(),
  duration: durationSchema,
  amount: z.union([
    z.strictObject({ percentOff: z.int().min(1).max(99) }),
    z.strictObject({ amountOffCents: z.int().positive() }),
  ]),
});
export const discountCatalog = z.array(row);
export type DiscountRow = z.infer<typeof row>;
const countryCode = z.string().regex(/^[A-Z]{2}$/);
export const discountRequest = z.strictObject({
  selection: row.shape.selection,
  key: z.string().regex(/^[a-f0-9]{64}$/),
});
export const paymentDiscount = discountRequest.extend({ snapshot: z.string().min(1).max(1024) });
const snapshot = row.extend({
  country: countryCode,
  subtotal: z.int().positive(),
  total: z.int().positive(),
});
export type DiscountTerms = z.infer<typeof snapshot>;
type Environment = Record<string, string | undefined>;

function unavailable(): never {
  throw new Error("Membership discount unavailable");
}

function calculate(
  entry: z.infer<typeof row>,
  country: string,
  now: number,
  stage: "checkout" | "fulfillment",
) {
  const { amount, interval, coupon, expiresAt, selection, duration } = entry;
  const common = {
    merchantCouponId: coupon,
    expiresAtMs: expiresAt === null ? null : expiresAt * 1000,
  };
  if (selection === "ppp" && duration.kind !== "forever") return null;
  const quote = quoteMembership(
    {
      productId: PRO_PRODUCT,
      interval,
      quantity: 1,
      quotedAtMs: now,
      selection:
        selection === "ppp"
          ? { ...common, ...amount, _tag: "PurchasingPowerParity", country }
          : "percentOff" in amount
            ? { ...common, ...amount, _tag: "PercentageCoupon" }
            : { ...common, ...amount, _tag: "FixedAmountCoupon", currency: "usd" },
    },
    stage,
  );
  if (!("totalCents" in quote)) return null;
  return snapshot.parse({
    ...entry,
    country,
    subtotal: quote.subtotalCents,
    total: quote.totalCents,
  });
}

// The schema fixes field order. Quote time is deliberately absent so retries
// of the same offer share both the reservation and Stripe idempotency key.
export function discountKey(terms: DiscountTerms) {
  return createHash("sha256")
    .update("pro-offer-v1:" + JSON.stringify(snapshot.parse(terms)))
    .digest("hex");
}

export function resolveDiscount(
  selection: string,
  interval: ProInterval,
  country: string,
  catalog: unknown,
  env: Environment = process.env,
  now = Date.now(),
) {
  if (env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] !== "1") unavailable();
  const entries = discountCatalog.safeParse(catalog);
  if (!entries.success) unavailable();
  const candidates = entries.data.filter(
    (entry) =>
      entry.selection === selection &&
      entry.interval === interval &&
      (entry.expiresAt === null || entry.expiresAt * 1000 > now),
  );
  if (!candidates.length && selection === "sale") return null;
  const matches = candidates
    .map((entry) => calculate(entry, country, now, "checkout"))
    .filter((terms) => terms !== null);
  const [terms] = matches;
  if (!terms || matches.length !== 1 || (selection !== "ppp" && candidates.length !== 1))
    unavailable();
  return terms;
}

export function verifyDiscount(
  request: unknown,
  interval: ProInterval,
  country: string,
  catalog: unknown,
  env: Environment = process.env,
) {
  const parsed = discountRequest.safeParse(request);
  if (!parsed.success) unavailable();
  const terms = resolveDiscount(parsed.data.selection, interval, country, catalog, env);
  if (!terms || discountKey(terms) !== parsed.data.key) unavailable();
  return terms;
}

// Delivery reads the accepted snapshot even after sales close or the catalog
// changes. Compare expiry with session creation, never webhook delivery time.
export function readDiscount(value: string, created: number, stage: "checkout" | "fulfillment") {
  try {
    const terms = snapshot.parse(JSON.parse(value));
    const { country, subtotal, total, ...entry } = terms;
    const expected = calculate(entry, country, created * 1000, stage);
    if (expected && expected.subtotal === subtotal && expected.total === total) return terms;
  } catch {
    return null;
  }
  return null;
}

/** Only for authenticated web-to-Builder requests. Reprice the server's offer
 * at checkout time without giving Builder access to the membership database. */
export function verifyPaymentDiscount(
  request: z.infer<typeof paymentDiscount>,
  interval: ProInterval,
  country: string,
  env: Environment,
) {
  if (env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] !== "1") unavailable();
  const terms = readDiscount(request.snapshot, Date.now() / 1000, "checkout");
  if (
    !terms ||
    terms.interval !== interval ||
    terms.country !== country ||
    terms.selection !== request.selection ||
    discountKey(terms) !== request.key
  )
    unavailable();
  return terms;
}
