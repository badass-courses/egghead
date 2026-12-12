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
  if (!cadence) unavailable();
  for (const [index, tier] of stripe.tiers.entries()) {
    if (
      tier.up_to !== PRO_BANDS[index] ||
      tier.unit_amount !== proSeatCents(cadence, tier.up_to ?? 100) ||
      (tier.unit_amount_decimal != null && Number(tier.unit_amount_decimal) !== tier.unit_amount) ||
      (tier.flat_amount_decimal != null && Number(tier.flat_amount_decimal) !== 0)
    )
      unavailable();
  }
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
  if (quote !== String(proSeatCents(cadence, quantity) * quantity)) unavailable();
  return { stripePrice, merchantProduct };
}
