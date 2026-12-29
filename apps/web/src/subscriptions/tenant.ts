import { belongsToEgghead } from "@egghead/core/egghead-tenant";
import { SubscriptionDataError } from "./alerts";

/** The same catalogue and customer/product metadata vetoes as shadow. Reads only.
 * A marker claiming CB ownership never establishes tenant membership. Ownership
 * independently waits for the verified customer.deleted receipt, so terminal
 * delivery is not lost. The builder ends disputed plans by the same rule.
 */
export async function assertEggheadSubscriptionTenant(
  ...args: Parameters<typeof belongsToEgghead>
) {
  if (!(await belongsToEgghead(...args)))
    throw new SubscriptionDataError("not-egghead", "Subscription is outside the egghead tenant");
}
