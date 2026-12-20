import { z } from "zod";
import { readDiscount, type DiscountTerms } from "./catalog";
import type { ProInterval } from "@egghead/core/membership-offer";

const coupon = z.object({
  id: z.string(),
  livemode: z.boolean(),
  amount_off: z.int().nullable(),
  percent_off: z.number().nullable(),
  currency: z.string().nullable(),
  duration: z.string(),
  duration_in_months: z.int().nullable(),
});

function matchesCoupon(actual: z.infer<typeof coupon>, terms: DiscountTerms, live: boolean) {
  const { amount, duration } = terms;
  return (
    actual.id === terms.coupon &&
    actual.livemode === live &&
    actual.duration === duration.kind &&
    actual.duration_in_months === (duration.kind === "repeating" ? duration.months : null) &&
    ("percentOff" in amount
      ? actual.percent_off === amount.percentOff && actual.amount_off === null
      : actual.amount_off === amount.amountOffCents &&
        actual.currency === "usd" &&
        actual.percent_off === null)
  );
}

const available = coupon.extend({
  // Percentage coupons normally have no currency. Reject an explicit foreign
  // currency before opening checkout without changing paid-order delivery.
  currency: z.literal("usd").nullable(),
  valid: z.literal(true),
  redeem_by: z.int().nullable(),
  applies_to: z.object({ products: z.array(z.string()) }).optional(),
});

export function verifyStripeCoupon(
  raw: unknown,
  terms: DiscountTerms,
  live: boolean,
  product: string,
  now = Date.now(),
) {
  const parsed = available.safeParse(raw);
  if (
    !parsed.success ||
    !matchesCoupon(parsed.data, terms, live) ||
    (parsed.data.applies_to && !parsed.data.applies_to.products.includes(product)) ||
    (parsed.data.redeem_by !== null && parsed.data.redeem_by * 1000 <= now) ||
    (terms.expiresAt !== null && terms.expiresAt * 1000 <= now)
  )
    throw new Error("Membership coupon unavailable");
}

const session = z.object({
  created: z.int().positive(),
  currency: z.literal("usd"),
  amount_subtotal: z.int().positive(),
  amount_total: z.int().positive(),
  payment_method_types: z.tuple([z.literal("card")]),
  total_details: z.object({ amount_discount: z.int().positive(), amount_tax: z.literal(0) }),
  metadata: z.object({ egghead_discount: z.string(), country: z.string() }),
});

export function matchesDiscountSession(raw: unknown, terms: DiscountTerms) {
  const parsed = session.safeParse(raw);
  if (!parsed.success) return false;
  const data = parsed.data;
  return (
    data.metadata.egghead_discount === JSON.stringify(terms) &&
    data.metadata.country === terms.country &&
    data.amount_total === terms.total &&
    data.amount_subtotal === terms.subtotal &&
    data.total_details.amount_discount === terms.subtotal - terms.total &&
    (terms.expiresAt === null || data.created < terms.expiresAt)
  );
}

const reference = z.string().min(1);
const paid = session.extend({
  payment_status: z.enum(["paid", "no_payment_required"]),
  customer: z.object({ id: reference }),
  subscription: z.object({
    id: reference,
    metadata: session.shape.metadata,
    discounts: z.array(reference).max(1),
  }),
  invoice: z.object({
    livemode: z.boolean(),
    billing_reason: z.literal("subscription_create"),
    status: z.literal("paid"),
    currency: z.literal("usd"),
    customer: reference,
    subscription: reference,
    amount_paid: z.int().nonnegative(),
    amount_remaining: z.literal(0),
    starting_balance: z.int().nonpositive(),
    ending_balance: z.int().nonpositive(),
    subtotal: z.int().positive(),
    total: z.int().positive(),
    discounts: z.tuple([
      z.object({
        id: reference,
        coupon,
        promotion_code: z.null(),
        subscription: reference,
        end: z.int().positive().nullable(),
      }),
    ]),
    total_discount_amounts: z.tuple([
      z.object({ amount: z.int().positive(), discount: reference }),
    ]),
  }),
});

/** Use the original invoice. A once-only discount may already have disappeared
 * from the current subscription by the time the webhook is replayed. */
export function matchesDiscountPayment(raw: unknown, interval: ProInterval, live: boolean) {
  const parsed = paid.safeParse(raw);
  if (!parsed.success) return false;
  const { created, metadata, subscription, customer, invoice } = parsed.data;
  const terms = readDiscount(metadata.egghead_discount, created, "fulfillment");
  // Stripe records credit as a negative balance. Only the credit consumed by
  // this finalized invoice counts, even if some remains for the next invoice.
  const appliedCredit = invoice.ending_balance - invoice.starting_balance;
  const [discount] = invoice.discounts;
  const [line] = invoice.total_discount_amounts;
  // A still-running discount must remain attached to this subscription.
  const ongoing =
    discount.coupon.duration === "forever" ||
    (discount.end !== null && discount.end * 1000 > Date.now());
  return (
    terms !== null &&
    terms.interval === interval &&
    matchesDiscountSession(raw, terms) &&
    subscription.metadata.egghead_discount === metadata.egghead_discount &&
    subscription.metadata.country === terms.country &&
    invoice.livemode === live &&
    invoice.customer === customer.id &&
    invoice.subscription === subscription.id &&
    invoice.subtotal === terms.subtotal &&
    invoice.total === terms.total &&
    appliedCredit >= 0 &&
    invoice.amount_paid + appliedCredit === terms.total &&
    (parsed.data.payment_status === "paid" || invoice.amount_paid === 0) &&
    line.amount === terms.subtotal - terms.total &&
    line.discount === discount.id &&
    discount.subscription === subscription.id &&
    (discount.coupon.duration === "repeating") === (discount.end !== null) &&
    (subscription.discounts[0] === discount.id || (!ongoing && !subscription.discounts.length)) &&
    matchesCoupon(discount.coupon, terms, live)
  );
}
