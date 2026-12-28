import { NATIVE_SIGNUP_MARK } from "@egghead/core/membership-offer";
import { z } from "zod";
import { PRO_PRODUCT } from "./public-offer";

const id = z.string().min(1).max(191);
const intent = z.uuidv4();

/**
 * The stamp a native guest individual checkout puts on its session and its
 * Stripe subscription: CourseBuilder-owned, one intent id in both checkout
 * fields, and no team, account or client tag. Native fulfilment verifies the
 * whole session against it; the billing snapshot uses it to recognise a
 * checkout that is still writing its first row.
 */
export const guestIndividualStamp = z
  .object({
    site: z.literal("egghead.io"),
    egghead_owner: z.literal("cb"),
    egghead_checkout: z.literal("membership-v1"),
    egghead_checkout_id: intent,
    signup: z.literal(NATIVE_SIGNUP_MARK),
    signup_intent_id: intent,
    productId: z.literal(PRO_PRODUCT),
    priceId: id,
    bulk: z.literal("false"),
    egghead_discount: z.string().optional(),
  })
  .passthrough()
  .refine(
    (tags) =>
      tags["egghead_team"] === undefined &&
      tags["orderKey"] === undefined &&
      tags["userId"] === undefined &&
      tags["organizationId"] === undefined &&
      tags["client_id"] === undefined,
  );

/** A Stripe subscription stamped by a native guest individual checkout. */
export function isGuestIndividualMark(metadata: unknown) {
  const parsed = guestIndividualStamp.safeParse(metadata);
  return parsed.success && parsed.data.signup_intent_id === parsed.data.egghead_checkout_id;
}
