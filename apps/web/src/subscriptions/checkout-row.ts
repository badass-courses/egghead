import type { VerifiedTeam } from "./team-fulfillment";
import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { getMembershipDatabase } from "./database";
import { merchantSubscription, subscription } from "../db/schema";
import { FixedMessageError, SubscriptionDataError } from "./alerts";
import { initialCheckoutState } from "./checkout-state";
import type { SubscriptionSnapshot } from "./lifecycle";

export function checkoutSubscriptionId(providerId: string) {
  return `cb_sub_${createHash("sha256").update(providerId).digest("hex")}`;
}

/** Publish the buyer seat with the row, and return the actual persisted identity.
 * Lock the merchant row because merchantSubscriptionId is indexed, not unique.
 * Existing rows (including pre-deploy rosters) are never silently overwritten.
 */
export async function persistCheckoutSubscription(
  input: {
    merchantSubscriptionId: string;
    organizationId: string;
    productId: string;
    buyerId: string;
    teamCheckout?: VerifiedTeam["receipt"];
    snapshot: SubscriptionSnapshot;
  },
  db: Pick<ReturnType<typeof getMembershipDatabase>, "transaction"> = getMembershipDatabase(),
) {
  return db.transaction(async (transaction) => {
    const [merchant] = await transaction
      .select({ id: merchantSubscription.id })
      .from(merchantSubscription)
      .where(eq(merchantSubscription.id, input.merchantSubscriptionId))
      .for("update");
    if (!merchant) throw new FixedMessageError("Checkout merchant subscription is missing");
    const find = async () => {
      const [row, duplicate] = await transaction.query.subscription.findMany({
        where: eq(subscription.merchantSubscriptionId, merchant.id),
        limit: 2,
      });
      if (duplicate)
        throw new SubscriptionDataError(
          "subscription-identity-collision",
          "Several subscriptions match this checkout",
        );
      return row;
    };
    const existing = await find();
    if (existing) return existing;
    const state = initialCheckoutState(input.buyerId, input.snapshot, Date.now());
    const id = checkoutSubscriptionId(input.snapshot.stripeSubscriptionId);
    await transaction
      .insert(subscription)
      .values({
        id,
        merchantSubscriptionId: merchant.id,
        organizationId: input.organizationId,
        productId: input.productId,
        status: state.status,
        fields: {
          ...(input.teamCheckout ? { teamCheckout: input.teamCheckout } : {}),
          ownerId: input.buyerId,
          seats: state.seats,
          membershipKind: state.kind,
          membershipState: state,
        },
      })
      .onDuplicateKeyUpdate({ set: { id: sql`${subscription.id}` } });
    const persisted = await find();
    if (!persisted)
      throw new SubscriptionDataError(
        "subscription-identity-collision",
        "Checkout subscription identity collision",
      );
    return persisted;
  });
}
