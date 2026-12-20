import { z } from "zod";
import { SubscriptionDataError } from "./alerts";
import { isEggheadSubscription, type TenantCatalogue } from "@egghead/core/egghead-tenant";

const reference = z.union([z.string().min(1), z.object({ id: z.string().min(1) })]);
const tenantObject = z.object({
  metadata: z.record(z.string(), z.string()).default({}),
  deleted: z.boolean().optional(),
});
const subscriptionTenant = z.object({
  customer: reference,
  items: z.object({
    data: z
      .array(
        z.object({
          price: z.object({ product: reference }).optional(),
          plan: z.object({ product: reference }).optional(),
        }),
      )
      .min(1),
  }),
});
const idOf = (value: z.infer<typeof reference>) => (typeof value === "string" ? value : value.id);
function refuseTenant(): never {
  throw new SubscriptionDataError("not-egghead", "Subscription is outside the egghead tenant");
}

/** The same catalogue and customer/product metadata vetoes as shadow. Reads only.
 * A marker claiming CB ownership never establishes tenant membership.
 */
export async function assertEggheadSubscriptionTenant(
  raw: unknown,
  read: (resource: "customers" | "products", id: string) => Promise<unknown>,
  catalogue?: TenantCatalogue,
) {
  const subscriptionMetadata = tenantObject.parse(raw).metadata;
  if (!isEggheadSubscription(raw, subscriptionMetadata, catalogue)) refuseTenant();
  const subscription = subscriptionTenant.parse(raw);
  const customer = tenantObject.parse(await read("customers", idOf(subscription.customer)));
  // A tombstone has no customer metadata to veto. The subscription catalogue
  // and product metadata still establish tenancy. Ownership independently waits
  // for the verified customer.deleted receipt, so terminal delivery is not lost.
  if (!isEggheadSubscription(raw, customer.metadata, catalogue)) refuseTenant();
  await Promise.all(
    subscription.items.data.map(async (item) => {
      const product = item.price?.product ?? item.plan?.product;
      if (!product) refuseTenant();
      const metadata = tenantObject.parse(await read("products", idOf(product))).metadata;
      if (!isEggheadSubscription(raw, metadata, catalogue)) refuseTenant();
    }),
  );
}
