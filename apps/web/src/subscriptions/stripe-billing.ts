import { isGuestIndividualMark } from "./guest-individual-mark";
import { isGuestTeamMark, hasTeamMark } from "./team-fulfillment";
import { PRO_PRODUCT } from "./public-offer";
import type { PaymentsProviderConfig } from "@coursebuilder/core/types";
import { z } from "zod";
import {
  retrieveStripeEventCreatedAt,
  retrieveEggheadStripeSubscription,
  stripeCustomerBelongsToEgghead,
} from "../coursebuilder/stripe-provider";
import {
  getLocalMembershipServices,
  isLocalMembershipEnabled,
  LOCAL_MEMBERSHIP_ID,
} from "../local-membership/catalog";
import { SubscriptionDataError } from "./alerts";
import { billingEventSchema, subscriptionSnapshotSchema } from "./lifecycle";
import { getStripeSubscriptionCurrentPeriodEnd, getStripeSubscriptionQuantity } from "./stripe";

const stripeBillingShapeSchema = z
  .object({
    id: z.string().min(1),
    status: subscriptionSnapshotSchema.shape.status,
    created: z.number().int().nonnegative().optional(),
    customer: z
      .union([z.string().min(1), z.object({ id: z.string().min(1) }).passthrough()])
      .optional(),
    metadata: z
      .object({ bulk: z.enum(["true", "false"]).optional() })
      .passthrough()
      .optional(),
    items: z.object({
      has_more: z.boolean().optional(),
      data: z
        .array(
          z.object({ quantity: z.number().int().positive().nullable().optional() }).passthrough(),
        )
        .length(1),
    }),
  })
  .passthrough();

export function normalizeStripeBillingSnapshot(
  rawSubscription: unknown,
  event: z.infer<typeof billingEventSchema>,
) {
  // Shapes the lifecycle cannot represent (several items, an unknown status) will
  // never decode on retry, so they surface as data errors to acknowledge and alert.
  const parsed = stripeBillingShapeSchema.safeParse(rawSubscription);
  if (!parsed.success)
    throw new SubscriptionDataError(
      "unsupported-stripe-shape",
      "The Stripe subscription is not a single-item subscription with a known status",
    );
  const billing = parsed.data;
  const quantity = billing.items.data[0]?.quantity;
  const nativeTeam = hasTeamMark(billing.metadata);
  if (nativeTeam && (typeof quantity !== "number" || billing.items["has_more"] === true))
    throw new SubscriptionDataError(
      "unsupported-stripe-shape",
      "Team subscription needs one explicit quantity",
    );
  const snapshot = subscriptionSnapshotSchema.safeParse({
    stripeSubscriptionId: billing.id,
    stripeCustomerId:
      typeof billing.customer === "string" ? billing.customer : (billing.customer?.id ?? null),
    ...(billing.metadata?.bulk
      ? { initialKind: billing.metadata.bulk === "true" ? "team" : "individual" }
      : {}),
    status: billing.status,
    ...(billing.created !== undefined &&
    billing.metadata?.["egghead_owner"] === "cb" &&
    ((billing.metadata["signup"] === undefined &&
      typeof billing.metadata["organizationId"] === "string" &&
      typeof billing.metadata["userId"] === "string") ||
      isGuestTeamMark(billing.metadata, billing["livemode"]) ||
      // A native guest individual checkout: its row waits on fulfilment,
      // never on a team handover.
      isGuestIndividualMark(billing.metadata))
      ? { checkoutCreatedAt: billing.created }
      : {}),
    seats: getStripeSubscriptionQuantity(rawSubscription),
    seatsReported: typeof quantity === "number",
    currentPeriodEnd: getStripeSubscriptionCurrentPeriodEnd(rawSubscription),
    event,
  });
  if (!snapshot.success)
    throw new SubscriptionDataError(
      "unsupported-stripe-shape",
      "The Stripe subscription has no usable quantity or billing period",
    );
  return snapshot.data;
}

/** Local preview uses only its existing test-mode merchant mapping, never a metadata-only tenant claim. */
async function localTenantCatalogue() {
  if (isLocalMembershipEnabled()) {
    const { adapter } = getLocalMembershipServices();
    const merchant = await adapter.getMerchantProductForProductId(
      process.env["EGGHEAD_SUBSCRIPTION_PRODUCT_ID"] === PRO_PRODUCT
        ? PRO_PRODUCT
        : LOCAL_MEMBERSHIP_ID,
    );
    if (!merchant?.identifier)
      throw new SubscriptionDataError("not-egghead", "Local membership mapping is missing");
    return { products: [merchant.identifier], prices: [] };
  }
  return undefined;
}

export async function loadTenantStripeSubscription(
  provider: PaymentsProviderConfig,
  subscriptionId: string,
) {
  return retrieveEggheadStripeSubscription(provider, subscriptionId, await localTenantCatalogue());
}

export async function deletedCustomerBelongsToEgghead(
  provider: PaymentsProviderConfig,
  customerId: string,
  metadata: Record<string, string>,
) {
  return stripeCustomerBelongsToEgghead(
    provider,
    customerId,
    metadata,
    await localTenantCatalogue(),
  );
}

export async function loadStripeSubscriptionSnapshot(
  provider: PaymentsProviderConfig,
  subscriptionId: string,
  event: Pick<z.infer<typeof billingEventSchema>, "id" | "kind"> & { createdAt?: number },
) {
  // Published update events omit creation time; retrieve the original event at this boundary.
  const createdAt = event.createdAt ?? (await retrieveStripeEventCreatedAt(provider, event.id));
  const observedAt = Date.now();
  const billing = await loadTenantStripeSubscription(provider, subscriptionId);
  return normalizeStripeBillingSnapshot(billing, { ...event, createdAt, observedAt });
}
