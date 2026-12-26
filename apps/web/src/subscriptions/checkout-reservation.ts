import { contentReturnPath } from "@egghead/core/content-return";
import { discountKey, readDiscount, type DiscountTerms } from "@egghead/discounts/catalog";
import { CHECKOUT_SESSION_SECONDS } from "@egghead/core/checkout-session";
import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { z } from "zod";

import { subscriptionCheckoutQuantitySchema } from "./team-contracts";

export const CHECKOUT_RESERVATION_FIELD = "stripeSubscriptionCheckout";
const PENDING_TTL_SECONDS = 2 * 60;

export function subscriptionCheckoutIdempotencyKey(attemptToken: string) {
  return `egghead-subscription-checkout:${attemptToken}`;
}

const reservationSchema = z.object({
  country: z.string(),
  pendingUntil: z.number().int(),
  productId: z.string(),
  priceId: z.string().optional(),
  returnTo: z.string().optional(),
  quantity: subscriptionCheckoutQuantitySchema.default(1),
  sessionExpiresAt: z.number().int().optional(),
  /** When Stripe must close this attempt's session, pinned as it is reserved. Its
   * create key depends only on the token, so every create of the attempt sends
   * this same value. One reserved before this has none, and never gets one: its
   * create may already be in Stripe without it. */
  checkoutExpiresAt: z.number().int().optional(),
  sessionId: z.string().optional(),
  token: z.string(),
  version: z.literal(2).optional(),
});

export type CheckoutReservation = z.infer<typeof reservationSchema>;

export function readCheckoutReservation(value: unknown): CheckoutReservation | null {
  const parsed = reservationSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

type ReservationDecision =
  | { kind: "reuse"; reservation: CheckoutReservation }
  | { kind: "pending" }
  | { kind: "expire"; sessionId: string }
  | { kind: "replace"; reservation: CheckoutReservation };

/** A checkout attempt owns one selection and one Stripe session. */
export function decideCheckoutReservation(input: {
  current: CheckoutReservation | null;
  country: string;
  now: number;
  productId: string;
  priceId: string;
  quantity: number;
  token: string;
  returnTo?: string | undefined;
  confirmedExpiredSessionId?: string;
  discount?: DiscountTerms | undefined;
}): ReservationDecision {
  const { current, now, productId, discount, quantity } = input;
  // Keep the public price unchanged. Older readers also see the tagged local
  // price as a different choice and must close it before selling full price.
  if (
    discount &&
    (productId !== PRO_PRODUCT ||
      quantity !== 1 ||
      input.priceId !== PRO_PRODUCT + "-" + discount.interval ||
      discount.country !== input.country ||
      !readDiscount(JSON.stringify(discount), now, "checkout"))
  )
    throw new Error("Invalid or expired membership offer");
  const priceId = discount ? input.priceId + ":" + discountKey(discount) : input.priceId;
  // A different return changes Stripe parameters, so it needs a new attempt.
  const returnTo = contentReturnPath(input.returnTo) ?? undefined;
  const expiresAt = current?.sessionExpiresAt ?? current?.pendingUntil ?? 0;
  const isActive =
    expiresAt > now &&
    !(input.confirmedExpiredSessionId && current?.sessionId === input.confirmedExpiredSessionId);

  if (current && isActive) {
    if (
      current.version === 2 &&
      current.productId === productId &&
      current.priceId === priceId &&
      current.returnTo === returnTo &&
      current.quantity === quantity
    ) {
      return { kind: "reuse", reservation: current };
    }
    return current.sessionId
      ? { kind: "expire", sessionId: current.sessionId }
      : { kind: "pending" };
  }

  return {
    kind: "replace",
    reservation: {
      country: input.country,
      ...(returnTo ? { returnTo } : {}),
      pendingUntil: now + PENDING_TTL_SECONDS,
      // 35 minutes: a replay inside the two pending minutes still leaves Stripe
      // more than its 30-minute minimum.
      checkoutExpiresAt: now + CHECKOUT_SESSION_SECONDS,
      productId,
      priceId,
      quantity,
      token: input.token,
      version: 2,
    },
  };
}

/**
 * Organization fields without this attempt's reservation, or null when there is
 * nothing to release: the reservation belongs to another attempt, or it already
 * holds a Stripe session (that one expires through Stripe).
 */
export function releaseCheckoutReservation(
  fields: Record<string, unknown>,
  token: string,
): Record<string, unknown> | null {
  const current = readCheckoutReservation(fields[CHECKOUT_RESERVATION_FIELD]);
  if (!current || current.token !== token || current.sessionId) return null;
  const { [CHECKOUT_RESERVATION_FIELD]: _released, ...rest } = fields;
  return rest;
}
