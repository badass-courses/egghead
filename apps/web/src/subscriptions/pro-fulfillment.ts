import { matchesDiscountPayment } from "@egghead/discounts/stripe";
import { z } from "zod";
import { guestCustomerIntent } from "@egghead/core/own-plan";
import { isMembershipCustomer } from "./pilot";
import { PRO_PRODUCT, proInterval, proSeatCents } from "./public-offer";

const stamp = z.object({
  egghead_checkout: z.literal("membership-v1"),
  egghead_checkout_id: z.uuidv4(),
  egghead_discount: z.string().optional(),
  client_id: z.literal("").optional(),
  egghead_owner: z.literal("cb"),
  site: z.literal("egghead.io"),
  productId: z.literal(PRO_PRODUCT),
  priceId: z.string(),
  userId: z.string().min(1),
  organizationId: z.string().min(1),
  bulk: z.enum(["true", "false"]),
  egghead_team: z.never().optional(),
  orderKey: z.never().optional(),
});
const purchase = z.object({
  livemode: z.boolean(),
  currency: z.literal("usd"),
  payment_status: z.enum(["paid", "no_payment_required"]),
  amount_subtotal: z.number().int().positive(),
  amount_total: z.number().int().positive(),
  metadata: stamp,
  total_details: z.object({ amount_discount: z.int() }).nullish(),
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
            id: z.string().min(1),
            product: z.union([
              z.string().min(1),
              z.object({ id: z.string().min(1) }).transform((p) => p.id),
            ]),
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
export function matchesProPurchase(
  expanded: unknown,
  live: boolean,
  seats: number,
  env: Record<string, string | undefined> = process.env,
) {
  const parsed = purchase.safeParse(expanded);
  if (!parsed.success) return false;
  const { subscription, customer, metadata, amount_subtotal, amount_total, livemode } = parsed.data;
  const { price, quantity } = subscription.items.data[0];
  const cadence = proInterval(price.recurring.interval, price.recurring.interval_count);
  return Boolean(
    cadence &&
    (!live ||
      (price.product === env["EGGHEAD_PRO_PRODUCT"] &&
        price.id === env["EGGHEAD_PRO_" + cadence.toUpperCase() + "_PRICE"])) &&
    quantity === seats &&
    [livemode, subscription.livemode, customer.livemode, price.livemode].every(
      (mode) => mode === live,
    ) &&
    metadata.bulk === String(quantity > 1) &&
    metadata.priceId === `${PRO_PRODUCT}-${cadence}` &&
    metadata.egghead_checkout_id === subscription.metadata.egghead_checkout_id &&
    metadata.bulk === subscription.metadata.bulk &&
    metadata.userId === subscription.metadata.userId &&
    metadata.organizationId === subscription.metadata.organizationId &&
    metadata.priceId === subscription.metadata.priceId &&
    // A signed-out purchase's customer names no user. Delivery then goes by our own
    // customer row, read under lock (storeMembershipCheckoutRows).
    (isMembershipCustomer(customer.metadata, metadata.userId) ||
      guestCustomerIntent(customer.metadata) !== null) &&
    amount_subtotal === proSeatCents(cadence, quantity) * quantity &&
    (metadata.egghead_discount !== undefined || subscription.metadata.egghead_discount !== undefined
      ? quantity === 1 && matchesDiscountPayment(expanded, cadence, live)
      : parsed.data.payment_status === "paid" &&
        amount_total === amount_subtotal &&
        !parsed.data.total_details?.amount_discount),
  );
}
