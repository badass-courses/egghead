import { z } from "zod";
import { isEggheadSubscription } from "./egghead-tenant";
import { isErasureSentinelUser } from "./erasure-sentinel";
import { finalOwner, ownerAt, readOwnerMarker } from "./owner-timeline";

/** Plans Stripe is still billing, or still trying to. */
export const RUNNING_PLAN_STATUSES = ["active", "past_due", "trialing"] as const;

export type RailsPortalRefusal =
  | "customer_deleted"
  | "customer_unreadable"
  | "customer_erased"
  | "customer_no_address"
  | "marker_unreadable"
  | "handover_scheduled"
  | "new_site_owner"
  | "new_site_checkout"
  | "tagged_other_member"
  | "plan_unreadable"
  | "plan_not_running"
  | "not_in_catalogue";

const tags = z
  .record(z.string(), z.string())
  .nullish()
  .transform((value) => value ?? {});
const customerSchema = z.object({
  id: z.string().min(1),
  livemode: z.literal(true),
  email: z.string().nullish(),
  metadata: tags,
});
const planSchema = z.object({
  id: z.string().min(1),
  livemode: z.literal(true),
  status: z.string(),
  customer: z.union([z.string(), z.object({ id: z.string() })]),
  metadata: tags,
});

/** Who bills this Stripe customer. No marker means Rails, as in event routing.
 * A handover that is only scheduled, or a marker that can't be trusted, is
 * neither owner's to act on.
 */
export function customerOwner(
  metadata: unknown,
  now: number,
): "rails" | "new_site_owner" | "handover_scheduled" | "marker_unreadable" {
  const marker = readOwnerMarker(metadata);
  if (marker.source === "unrecognized" || marker.mirrorMismatch) return "marker_unreadable";
  if (ownerAt(marker.timeline, now) === "cb") return "new_site_owner";
  if (
    finalOwner(marker.timeline) !== "rails" ||
    marker.timeline.some((entry) => entry.since > now && entry.owner !== "rails")
  )
    return "handover_scheduled";
  return "rails";
}

/** Why this member may not open billing for a plan Rails still bills, from
 * Stripe's own objects; null when they may. It proves nothing about who owns the
 * plan: the caller names the member from the database.
 */
export function railsPortalRefusal(input: {
  customer: unknown;
  subscription: unknown;
  userId: string;
  now: number;
}): RailsPortalRefusal | null {
  if (z.object({ deleted: z.literal(true) }).safeParse(input.customer).success)
    return "customer_deleted";
  const customer = customerSchema.safeParse(input.customer);
  if (!customer.success) return "customer_unreadable";
  const plan = planSchema.safeParse(input.subscription);
  if (!plan.success) return "plan_unreadable";
  if (!customer.data.email) return "customer_no_address";
  if (isErasureSentinelUser({ email: customer.data.email })) return "customer_erased";
  const owner = customerOwner(customer.data.metadata, input.now);
  if (owner !== "rails") return owner;
  if (customer.data.metadata["egghead_checkout"] !== undefined) return "new_site_checkout";
  const named = [customer.data.metadata["userId"], plan.data.metadata["userId"]];
  if (named.some((userId) => userId !== undefined && userId !== input.userId))
    return "tagged_other_member";
  const planCustomer =
    typeof plan.data.customer === "string" ? plan.data.customer : plan.data.customer.id;
  if (planCustomer !== customer.data.id) return "plan_unreadable";
  if (!RUNNING_PLAN_STATUSES.some((status) => status === plan.data.status))
    return "plan_not_running";
  return isEggheadSubscription(input.subscription, plan.data.metadata) ? null : "not_in_catalogue";
}
