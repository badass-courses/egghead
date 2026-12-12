import { z } from "zod";
import { isMembershipCustomer } from "./pilot";
import { PRO_PRODUCT, proInterval, proSeatCents } from "./public-offer";

const stamp = z.object({
  egghead_checkout: z.literal("membership-v1"),
  egghead_checkout_id: z.uuid(),
  egghead_owner: z.literal("cb"),
  site: z.literal("egghead.io"),
  productId: z.literal(PRO_PRODUCT),
  priceId: z.string(),
  userId: z.string().min(1),
  organizationId: z.string().min(1),
  bulk: z.enum(["true", "false"]),
});
const purchase = z.object({
  livemode: z.boolean(),
  currency: z.literal("usd"),
  payment_status: z.literal("paid"),
  amount_subtotal: z.number().int().positive(),
  amount_total: z.number().int().positive(),
  metadata: stamp,
  customer: z.object({ livemode: z.boolean(), metadata: z.record(z.string(), z.string()) }),
  subscription: z.object({
    livemode: z.boolean(),
    metadata: stamp,
    items: z.object({
      has_more: z.literal(false).optional(),
      data: z.tuple([
        z.object({
          quantity: z.number().int().min(1).max(100),
          price: z.object({
            currency: z.literal("usd"),
            livemode: z.boolean(),
            recurring: z.object({ interval: z.string(), interval_count: z.number().int() }),
          }),
        }),
      ]),
    }),
  }),
});

/** Compare the Stripe-fetched checkout against the price actually accepted,
 * even if the public offer later closes. Never look up the buyer by email.
 */
export function matchesProPurchase(expanded: unknown, live: boolean, seats: number) {
  const parsed = purchase.safeParse(expanded);
  if (!parsed.success) return false;
  const { subscription, customer, metadata, amount_subtotal, amount_total, livemode } = parsed.data;
  const { price, quantity } = subscription.items.data[0];
  const cadence = proInterval(price.recurring.interval, price.recurring.interval_count);
  return Boolean(
    cadence &&
    (!live || quantity === 1) &&
    quantity === seats &&
    [livemode, subscription.livemode, customer.livemode, price.livemode].every(
      (mode) => mode === live,
    ) &&
    metadata.bulk === String(quantity > 1) &&
    metadata.priceId === `${PRO_PRODUCT}-${cadence}` &&
    metadata.egghead_checkout_id === subscription.metadata.egghead_checkout_id &&
    metadata.bulk === subscription.metadata.bulk &&
    isMembershipCustomer(customer.metadata, metadata.userId) &&
    amount_total === amount_subtotal &&
    amount_total === proSeatCents(cadence, quantity) * quantity,
  );
}
