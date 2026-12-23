import { verifyDiscount } from "@egghead/discounts/catalog";
import { verifyStripeCoupon } from "@egghead/discounts/stripe";
import { loadDiscounts } from "./discount-catalog";
import { matchesProTiers } from "@egghead/core/membership-offer";
import type { Price } from "@coursebuilder/core/schemas/price-schema";
import { z } from "zod";
import { FixedMessageError } from "./alerts";
import { PRO_BANDS, PRO_PRODUCT, proInterval, proOffer, proSeatCents } from "./public-offer";
import type { getMembershipServices } from "./catalog";

type Services = NonNullable<ReturnType<typeof getMembershipServices>>;

const volumePrice = z.object({
  id: z.string(),
  product: z.string(),
  type: z.literal("recurring"),
  active: z.literal(true),
  currency: z.literal("usd"),
  livemode: z.boolean(),
  unit_amount: z.null(),
  transform_quantity: z.null(),
  billing_scheme: z.literal("tiered"),
  tiers_mode: z.literal("volume"),
  recurring: z.object({
    interval: z.string(),
    interval_count: z.number(),
    usage_type: z.literal("licensed"),
    trial_period_days: z.null().optional(),
  }),
  tiers: z
    .array(
      z.object({
        up_to: z.number().int().positive().nullable(),
        unit_amount: z.number().int().positive(),
        unit_amount_decimal: z.string().nullable().optional(),
        flat_amount: z.literal(0).nullish(),
        flat_amount_decimal: z.string().nullable().optional(),
      }),
    )
    .length(PRO_BANDS.length),
});
function unavailable(): never {
  throw new FixedMessageError("Subscription offer does not match current Pro pricing");
}

export function verifiedVolumePrice(raw: unknown) {
  const facts = volumePrice.safeParse(raw);
  if (!facts.success) unavailable();
  const stripe = facts.data;
  const cadence = proInterval(stripe.recurring.interval, stripe.recurring.interval_count);
  if (!cadence || !matchesProTiers(cadence, stripe.tiers)) unavailable();
  return { stripePrice: stripe, cadence };
}

/** The generic resolver supports per-unit Stripe prices only. Verify the
 * mapping and every tier against the same offer used to render pricing.
 */
export function verifyProPrice(raw: unknown, price: Price, product: string, live: boolean) {
  const { stripePrice, cadence } = verifiedVolumePrice(raw);
  const catalog = price.fields.stripe;
  if (
    proOffer(price) !== cadence ||
    !catalog ||
    stripePrice.id !== catalog.identifier ||
    stripePrice.product !== product ||
    catalog.productIdentifier !== product ||
    stripePrice.livemode !== live ||
    catalog.livemode !== live
  )
    unavailable();
  return { stripePrice, cadence };
}

export async function resolveProPrice(
  services: Services,
  price: Price,
  quantity: number,
  quote: unknown,
  discount?: { country: string; offer: unknown },
) {
  const { adapter, configuration, payments } = services;
  if (configuration.productId !== PRO_PRODUCT) unavailable();
  const merchantProduct = await adapter.getMerchantProductForProductId(PRO_PRODUCT);
  if (
    !merchantProduct?.identifier ||
    merchantProduct.status !== 1 ||
    merchantProduct.productId !== PRO_PRODUCT
  )
    unavailable();
  const mapping = await adapter.getMerchantPriceForPriceId?.(merchantProduct.id, price.id);
  if (
    !mapping?.identifier ||
    mapping.status !== 1 ||
    mapping.priceId !== price.id ||
    mapping.merchantAccountId !== merchantProduct.merchantAccountId ||
    mapping.merchantProductId !== merchantProduct.id ||
    mapping.identifier !== price.fields.stripe?.identifier
  )
    unavailable();
  const raw = await payments.stripe.prices.retrieve(mapping.identifier, { expand: ["tiers"] });
  const { stripePrice, cadence } = verifyProPrice(
    raw,
    price,
    merchantProduct.identifier,
    configuration.live,
  );
  if (
    configuration.live &&
    (stripePrice.product !== process.env["EGGHEAD_PRO_PRODUCT"] ||
      stripePrice.id !== process.env["EGGHEAD_PRO_" + cadence.toUpperCase() + "_PRICE"])
  )
    unavailable();
  if (discount !== undefined) {
    if (quantity !== 1) unavailable();
    const terms = verifyDiscount(discount.offer, cadence, discount.country, await loadDiscounts());
    if (quote !== String(terms.total)) unavailable();
    if (!configuration.live) {
      const coupon = await payments.stripe.coupons.retrieve(terms.coupon, {
        expand: ["applies_to"],
      });
      verifyStripeCoupon(coupon, terms, false, stripePrice.product);
    }
    return { stripePrice, merchantProduct, terms };
  }
  if (quote !== String(proSeatCents(cadence, quantity) * quantity)) unavailable();
  return { stripePrice, merchantProduct };
}
