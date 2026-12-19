import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import {
  isMembershipCustomer,
  isSignupGuestCustomer,
  PRO_PRODUCT,
  proInterval,
} from "@egghead/core/membership-offer";
import { quoteTeam, teamOrderKey } from "@egghead/core/team-offer";
import { z } from "zod";
import { isAsciiEmail } from "../signup/stored-email";
import { SubscriptionDataError } from "./alerts";
import type { CheckoutReferences } from "./checkout-fulfillment";
import type { SubscriptionSnapshot } from "./lifecycle";

const id = z.string().min(1).max(191);
const reference = z.union([id, z.object({ id }).transform((value) => value.id)]);
const stamp = z.strictObject({
  site: z.literal("egghead.io"),
  country: z.string().regex(/^[A-Z]{2}$/),
  productId: z.literal(PRO_PRODUCT),
  priceId: id,
  stripePriceId: id,
  egghead_owner: z.literal("cb"),
  egghead_checkout: z.literal("membership-v1"),
  egghead_checkout_id: z.uuid(),
  bulk: z.literal("true"),
  egghead_team: z.literal("team-volume-v1"),
  quantity: z.string().regex(/^(?:[2-9]|[1-9]\d|100)$/),
  orderKey: z.string().regex(/^[a-f0-9]{64}$/),
});
const guest = stamp
  .extend({ signup: z.literal("native"), signup_intent_id: z.uuid() })
  .refine((m) => m.signup_intent_id === m.egghead_checkout_id);
const actor = z.union([guest, stamp.extend({ userId: id, organizationId: id })]);

export function hasTeamMark(metadata: unknown) {
  const tags = z.record(z.string(), z.unknown()).safeParse(metadata);
  return (
    tags.success &&
    ("egghead_team" in tags.data ||
      "orderKey" in tags.data ||
      (tags.data["productId"] === PRO_PRODUCT && tags.data["bulk"] === "true"))
  );
}

export function isGuestTeamMark(metadata: unknown, livemode: unknown) {
  const result = guest.safeParse(metadata);
  if (!result.success || typeof livemode !== "boolean") return false;
  const m = result.data;
  const quote = quoteTeam(
    { interval: m.priceId.slice(PRO_PRODUCT.length + 1), quantity: m.quantity },
    { country: m.country, mode: livemode ? "live" : "test", pinnedPrice: m.stripePriceId },
  );
  return !!quote && m.priceId === quote.localPrice && teamOrderKey(quote) === m.orderKey;
}

const noDiscount = {
  discount: z.null().optional(),
  discounts: z.array(z.never()).nullish(),
  discount_amounts: z.array(z.never()).nullish(),
  promotion_code: z.null().optional(),
  coupon: z.null().optional(),
};

// The published event schema omits invoice and client_reference_id. Bind
// them to the signed stamps without forwarding arbitrary metadata or email.
export function teamEvidence(raw: unknown) {
  const parsed = z
    .object({
      id,
      customer: reference,
      subscription: reference,
      metadata: actor,
      invoice: id,
      client_reference_id: id,
      ...noDiscount,
      payment_method_types: z.tuple([z.literal("card")]),
      allow_promotion_codes: z.literal(false).nullish(),
      total_details: z.object({ amount_discount: z.literal(0) }),
    })
    .safeParse(raw);
  return parsed.success
    ? createHash("sha256")
        .update(
          JSON.stringify([
            parsed.data.id,
            parsed.data.customer,
            parsed.data.subscription,
            parsed.data.metadata,
            parsed.data.invoice,
            parsed.data.client_reference_id,
          ]),
        )
        .digest("hex")
    : "invalid";
}

const price = z.object({
  id,
  product: reference,
  currency: z.literal("usd"),
  livemode: z.boolean(),
  recurring: z.object({
    interval: z.string(),
    interval_count: z.int(),
    usage_type: z.literal("licensed"),
    trial_period_days: z.null().optional(),
  }),
  transform_quantity: z.null().optional(),
});
const amounts = {
  amount_subtotal: z.int().positive(),
  amount_total: z.int().positive(),
  currency: z.literal("usd"),
};
const one = <T extends z.ZodType>(line: T) =>
  z.object({ has_more: z.literal(false), data: z.tuple([line]) });
const quantity = z.int().min(2).max(100);
const sessionSchema = z.object({
  ...amounts,
  ...noDiscount,
  id,
  status: z.literal("complete"),
  mode: z.literal("subscription"),
  payment_status: z.literal("paid"),
  livemode: z.boolean(),
  client_reference_id: id,
  metadata: actor,
  payment_method_types: z.tuple([z.literal("card")]),
  allow_promotion_codes: z.literal(false).nullish(),
  total_details: z.object({
    amount_discount: z.literal(0),
    amount_tax: z.literal(0),
    amount_shipping: z.literal(0).nullable(),
  }),
  line_items: one(
    z.object({
      ...amounts,
      ...noDiscount,
      price,
      quantity,
      amount_discount: z.literal(0),
      adjustable_quantity: z.null().optional(),
    }),
  ),
  customer: z.object({
    ...noDiscount,
    id,
    livemode: z.boolean(),
    email: z.email(),
    metadata: z.record(z.string(), z.string()),
  }),
  subscription: z.object({
    ...noDiscount,
    id,
    customer: reference,
    livemode: z.boolean(),
    metadata: actor,
    trial_end: z.null().optional(),
    items: one(z.object({ ...noDiscount, quantity: z.int().min(1).max(100), price })),
  }),
  invoice: z.object({
    ...noDiscount,
    id,
    customer: reference,
    subscription: reference,
    livemode: z.boolean(),
    billing_reason: z.literal("subscription_create"),
    status: z.literal("paid"),
    currency: z.literal("usd"),
    amount_paid: z.int(),
    total: z.int(),
    subtotal: z.int(),
    amount_remaining: z.literal(0),
    total_discount_amounts: z.array(z.never()).nullish(),
    paid_out_of_band: z.literal(false).optional(),
    lines: one(
      z.object({
        ...noDiscount,
        price,
        quantity,
        amount: z.int(),
        currency: z.literal("usd"),
        period: z.object({ start: z.int().nonnegative(), end: z.int().positive() }),
      }),
    ),
  }),
});
export function holdTeam(): never {
  throw new SubscriptionDataError("checkout-buyer-unverified", "Team checkout needs buyer review");
}

export function verifyTeamPurchase(
  signed: CheckoutReferences,
  snapshot: SubscriptionSnapshot,
  expanded: unknown,
) {
  const parsed = sessionSchema.safeParse(expanded);
  if (!parsed.success) holdTeam();
  const session = parsed.data;
  const { customer, subscription, metadata: m, invoice } = session;
  const [line] = session.line_items.data;
  const [item] = subscription.items.data;
  const [paid] = invoice.lines.data;
  const cadence = proInterval(line.price.recurring.interval, line.price.recurring.interval_count);
  const quote = quoteTeam(
    { interval: cadence, quantity: line.quantity },
    { country: m.country, mode: signed.livemode ? "live" : "test", pinnedPrice: line.price.id },
  );
  const email = normalizeSuppressionEmail(customer.email);
  const tags = customer.metadata;
  const buyer =
    "signup" in m
      ? { kind: "guest" as const, intentId: m.signup_intent_id }
      : { kind: "signed" as const, userId: m.userId, organizationId: m.organizationId };
  const proof = teamEvidence({ ...session, invoice: invoice.id });
  if (
    !quote ||
    proof === "invalid" ||
    signed.metadata?.["egghead_team_evidence"] !== proof ||
    signed.payment_status !== "paid" ||
    signed.status !== "complete" ||
    signed.currency !== "usd" ||
    signed.id !== session.id ||
    signed.customer !== customer.id ||
    signed.subscription !== subscription.id ||
    subscription.customer !== customer.id ||
    invoice.customer !== customer.id ||
    invoice.subscription !== subscription.id ||
    snapshot.stripeCustomerId !== customer.id ||
    snapshot.stripeSubscriptionId !== subscription.id ||
    snapshot.seatsReported !== true ||
    snapshot.initialKind !== "team" ||
    snapshot.status === "trialing" ||
    ![customer, subscription, invoice, session, line.price].every(
      (row) => row.livemode === signed.livemode,
    ) ||
    !isAsciiEmail(customer.email) ||
    "client_id" in tags ||
    "egghead_discount" in tags ||
    "organizationId" in tags ||
    (buyer.kind === "guest"
      ? session.client_reference_id !== buyer.intentId ||
        customer.email !== email ||
        "userId" in tags ||
        !isSignupGuestCustomer(tags, buyer.intentId)
      : session.client_reference_id !== buyer.userId ||
        "signup" in tags ||
        "signup_intent_id" in tags ||
        !isMembershipCustomer(tags, buyer.userId)) ||
    !isDeepStrictEqual(m, subscription.metadata) ||
    quote.localPrice !== m.priceId ||
    quote.pinnedPrice !== m.stripePriceId ||
    teamOrderKey(quote) !== m.orderKey ||
    !isDeepStrictEqual(line.price, paid.price) ||
    !isDeepStrictEqual(line.price, item.price) ||
    String(line.quantity) !== m.quantity ||
    paid.quantity !== line.quantity ||
    paid.period.start >= paid.period.end ||
    ![
      signed.amount_total,
      signed.amount_subtotal,
      session.amount_total,
      session.amount_subtotal,
      line.amount_subtotal,
      line.amount_total,
      invoice.amount_paid,
      invoice.total,
      invoice.subtotal,
      paid.amount,
    ].every((cents) => cents === quote.totalCents)
  )
    holdTeam();
  return {
    buyer,
    email,
    price: line.price,
    checkoutId: m.egghead_checkout_id,
    orderKey: m.orderKey,
    currentQuantity: item.quantity,
    paidThrough: paid.period.end,
    receipt: { version: 1, origin: buyer.kind, attempt: proof, quote } as const,
  };
}
export type VerifiedTeam = ReturnType<typeof verifyTeamPurchase>;
