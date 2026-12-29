import { z } from "zod";

import { EGGHEAD_STRIPE_CATALOGUE } from "./egghead-catalogue";

export interface TenantCatalogue {
  readonly products: readonly string[];
  readonly prices: readonly string[];
}

const reference = z.union([z.string(), z.object({ id: z.string() })]);
const itemSchema = z.object({
  price: z.object({ id: z.string(), product: reference.optional() }).optional(),
  plan: z.object({ id: z.string(), product: reference.optional() }).optional(),
});
const tenantSubscriptionSchema = z.object({
  items: z.object({ data: z.array(itemSchema).min(1) }),
});

/** Older Egghead records can lack a site. An explicit different site vetoes a match. */
export function allowsEggheadSite(site: string | undefined) {
  return !site || site === "egghead" || site === "egghead.io";
}

/** Metadata can corroborate or veto a catalogue match, never establish one. */
export function isEggheadSubscription(
  raw: unknown,
  metadata: Record<string, string>,
  catalogue: TenantCatalogue = EGGHEAD_STRIPE_CATALOGUE,
) {
  const parsed = tenantSubscriptionSchema.safeParse(raw);
  if (!parsed.success) return false;
  if (!allowsEggheadSite(metadata["site"])) return false;
  return parsed.data.items.data.every((item) => {
    const price = item.price ?? item.plan;
    if (!price) return false;
    const product = typeof price.product === "string" ? price.product : price.product?.id;
    return (
      catalogue.prices.includes(price.id) ||
      (product !== undefined && catalogue.products.includes(product))
    );
  });
}

const owned = z.union([z.string().min(1), z.object({ id: z.string().min(1) })]);
const idOf = (value: z.infer<typeof owned>) => (typeof value === "string" ? value : value.id);
const tagged = z.object({ metadata: z.record(z.string(), z.string()).default({}) });
const ownedSubscription = z.object({
  customer: owned,
  items: z.object({
    data: z
      .array(
        z.object({
          price: z.object({ product: owned }).optional(),
          plan: z.object({ product: owned }).optional(),
        }),
      )
      .min(1),
  }),
});

/** The catalogue match, plus the vetoes on the subscription's own customer and
 * products. Reads only. Web and the builder both decide with this, so they can't
 * disagree about whose plan it is. An unreadable shape throws.
 */
export async function belongsToEgghead(
  raw: unknown,
  read: (resource: "customers" | "products", id: string) => Promise<unknown>,
  catalogue?: TenantCatalogue,
) {
  if (!isEggheadSubscription(raw, tagged.parse(raw).metadata, catalogue)) return false;
  const subscription = ownedSubscription.parse(raw);
  // A deleted customer has no metadata to veto. The catalogue and the product's
  // metadata still establish tenancy.
  const customer = tagged.parse(await read("customers", idOf(subscription.customer)));
  if (!isEggheadSubscription(raw, customer.metadata, catalogue)) return false;
  const products = await Promise.allSettled(
    subscription.items.data.map(async (item) => {
      const product = item.price?.product ?? item.plan?.product;
      if (!product) return false;
      const { metadata } = tagged.parse(await read("products", idOf(product)));
      return isEggheadSubscription(raw, metadata, catalogue);
    }),
  );
  // One product of another site settles it, also when another one couldn't be read.
  if (products.some((product) => product.status === "fulfilled" && !product.value)) return false;
  for (const product of products) if (product.status === "rejected") throw product.reason;
  return true;
}
