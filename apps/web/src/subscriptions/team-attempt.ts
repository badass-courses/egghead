import { createHash } from "node:crypto";
import { PRO_PRODUCT, proSeatCents } from "@egghead/core/membership-offer";
import { teamOrderKey, type TeamQuoteV1 } from "@egghead/core/team-offer";
import { z } from "zod";
import {
  signupCheckoutIdempotencyKey,
  signupCustomerIdempotencyKey,
} from "../signup/native-signup-checkout";
import { subscriptionCheckoutIdempotencyKey } from "./checkout-reservation";

const terms = z.strictObject({
  mode: z.enum(["test", "live"]),
  interval: z.enum(["monthly", "quarterly", "annual"]),
  country: z.string().regex(/^[A-Z]{2}$/),
  pinnedPrice: z
    .string()
    .regex(/^price_[a-zA-Z0-9]+$/)
    .max(255),
  quantity: z.int().min(1).max(100),
  unitCents: z.int().positive().max(15000),
  totalCents: z.int().positive().max(1500000),
  discountKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
});
const individualOrder = terms
  .omit({ quantity: true, unitCents: true })
  .extend({ kind: z.literal("individual") });
const teamOrder = z.strictObject({ kind: z.literal("team"), quote: z.unknown() });

/** Only server-verified terms enter this store. A discounted individual
 * selection includes the immutable discount digest and the actual amount. */
export type PaymentOrder = { kind: "team"; quote: TeamQuoteV1 } | z.infer<typeof individualOrder>;

// Fixed v1 tuple fits 512 ASCII bytes even with a 255-byte price and a
// 64-byte discount digest. Site, currency, product and local price follow
// from version and interval. No identity or contact data in the pin.
const pinSchema = z.tuple([
  z.literal(1),
  z.uuid(),
  terms.shape.mode,
  terms.shape.interval,
  terms.shape.country,
  terms.shape.pinnedPrice,
  terms.shape.quantity,
  terms.shape.unitCents,
  terms.shape.totalCents,
  terms.shape.discountKey,
]);
export type PaymentPin = ReturnType<typeof readPaymentPin>;

export function readPaymentPin(raw: string) {
  const [
    version,
    id,
    mode,
    interval,
    country,
    pinnedPrice,
    quantity,
    unitCents,
    totalCents,
    discountKey,
  ] = pinSchema.parse(JSON.parse(raw));
  if (totalCents !== unitCents * quantity || (quantity > 1 && discountKey !== null))
    throw new Error("Invalid payment pin");
  const quote = {
    version,
    site: "egghead.io",
    mode,
    product: PRO_PRODUCT,
    localPrice: `${PRO_PRODUCT}-${interval}`,
    pinnedPrice,
    interval,
    country,
    currency: "usd",
    quantity,
    unitCents,
    totalCents,
  } as const;
  const team = quantity > 1;
  const order = team ? { ...quote, discount: "none" } : { ...quote, discountKey };
  const orderKey = createHash("sha256")
    .update((team ? "team-volume-v1:" : "individual-v1:") + JSON.stringify(order))
    .digest("hex");
  return { id, orderKey, order, raw } as const;
}

export function pinPaymentOrder(input: PaymentOrder, id: string) {
  if (input.kind === "team") teamOrder.parse(input);
  else individualOrder.parse(input);
  const value =
    input.kind === "team"
      ? { ...input.quote, discountKey: null }
      : { ...input, quantity: 1, unitCents: input.totalCents };
  const { mode, interval, country, pinnedPrice, quantity, unitCents, totalCents, discountKey } =
    value;
  const raw = JSON.stringify([
    1,
    id,
    mode,
    interval,
    country,
    pinnedPrice,
    quantity,
    unitCents,
    totalCents,
    discountKey,
  ]);
  const result = readPaymentPin(raw);
  if (input.kind === "team") {
    if (teamOrderKey(input.quote) !== result.orderKey) throw new Error("Invalid team order");
  } else {
    const full = proSeatCents(interval, 1);
    if (discountKey === null ? totalCents !== full : totalCents >= full)
      throw new Error("Invalid individual amount");
  }
  return result;
}

// The legacy reservation reader treats this as sessionless and pending.
// Omitting its version prevents v2 reuse. Only the new writer clears it.
export function paymentMirror(token: string) {
  return {
    paymentVersion: 1,
    token,
    country: "",
    productId: PRO_PRODUCT,
    pendingUntil: Number.MAX_SAFE_INTEGER,
  } as const;
}

export type PaymentAttempt = {
  identityHmac: string;
  intentId: string;
  userId: string | null;
  attempt: number;
  pin: PaymentPin;
  startedAt: Date | null;
};

export function paymentKeys({ userId, intentId, attempt, pin }: PaymentAttempt) {
  return userId === null
    ? {
        checkout: signupCheckoutIdempotencyKey(intentId, attempt),
        customer: signupCustomerIdempotencyKey(intentId, attempt),
      }
    : { checkout: subscriptionCheckoutIdempotencyKey(pin.id) };
}

// Allow a margin inside Stripe's minimum 24-hour idempotency retention.
// Outside it, only reconciliation can advance the original attempt.
export const CREATE_REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000;
/** A session Stripe never made can't be made once its pinned expiry has
 * passed, and one it did make shows in Stripe's session list by then. The
 * margin gives that list time to catch up. */
export const PINNED_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/** At `at`, a `pay_opening` create counts as lost if its attempt began at or
 * before `startedBy`, or its session was pinned to expire at or before
 * `expiredBy`. The daily count (countStuckTeamCreates) and the manual
 * resolution (reviewedPaymentState) both use these, so they can't drift. */
export function lostCreateCutoffs(at: Date) {
  return {
    startedBy: new Date(at.getTime() - CREATE_REPLAY_WINDOW_MS),
    expiredBy: new Date(at.getTime() - PINNED_EXPIRY_MARGIN_MS),
  };
}

/** Whichever comes first: 23 hours after the attempt began, or 5 minutes
 * after its pinned session expiry. A row with no pinned expiry waits the 23
 * hours. */
export function isLostCreate(
  row: { attemptStartedAt: Date | null; sessionExpiresAt: Date | null },
  at: Date,
) {
  const { startedBy, expiredBy } = lostCreateCutoffs(at);
  return (
    (row.attemptStartedAt !== null && row.attemptStartedAt <= startedBy) ||
    (row.sessionExpiresAt !== null && row.sessionExpiresAt <= expiredBy)
  );
}

export function canReplayCreate(started: Date | null, now: Date) {
  if (!started) return false;
  const age = now.getTime() - started.getTime();
  return age >= 0 && age < CREATE_REPLAY_WINDOW_MS;
}

/** Verified server readback, never browser input. The provider adapter must
 * check ownership, the one recurring line and stamps before supplying it. */
export type PaymentObservation = {
  attemptId: string;
  orderKey: string;
  sessionId: string;
  expiresAt?: number;
  status: "open" | "expired" | "complete";
  paymentStatus: "unpaid" | "paid" | "no_payment_required";
  quantity: number;
  totalCents: number;
  pinnedPrice: string;
  mode: "test" | "live";
  currency: string;
};

export function observedState(pin: PaymentPin, session: PaymentObservation) {
  const order = pin.order;
  if (
    !session.sessionId ||
    session.sessionId.length > 255 ||
    session.attemptId !== pin.id ||
    session.orderKey !== pin.orderKey ||
    session.quantity !== order.quantity ||
    session.totalCents !== order.totalCents ||
    session.pinnedPrice !== order.pinnedPrice ||
    session.mode !== order.mode ||
    session.currency !== order.currency
  )
    return null;
  // `complete` alone is not a payment.
  if (session.status === "complete")
    return session.paymentStatus === "paid" ? "paid_pending" : null;
  if (session.paymentStatus !== "unpaid") return null;
  if (session.status === "expired") return "pay_expired";
  return session.status === "open" ? "pay_open" : null;
}

const review = z.strictObject({
  reviewer: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  reason: z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/),
});
const resolution = z.discriminatedUnion("outcome", [
  review.extend({
    outcome: z.literal("no_session_created"),
    checkoutKey: z.string(),
    verifiedAt: z.date(),
  }),
  review.extend({
    outcome: z.enum(["resume_fulfillment", "refunded_and_cancelled"]),
    sessionId: z.string().min(1),
  }),
]);
export type PaymentResolution = z.infer<typeof resolution>;

// Trusted operator evidence only. The caller must rule out any in-flight create
// and verify the exact key with Stripe after replay closes. A timeout, an empty
// local sessionId or a failed lookup is never evidence of absence. For
// `no_session_created`, `verifiedAt` is when Stripe's complete session list
// showed no session for this attempt, and it must be past isLostCreate.
export function reviewedPaymentState(
  row: {
    state: string;
    sessionId: string | null;
    attemptStartedAt: Date | null;
    sessionExpiresAt: Date | null;
  },
  checkoutKey: string,
  input: PaymentResolution,
  now: Date,
) {
  const proof = resolution.safeParse(input).data;
  if (!proof || !row.attemptStartedAt || !(now >= row.attemptStartedAt)) return null;
  if (proof.outcome === "no_session_created") {
    return row.state === "pay_opening" &&
      row.sessionId === null &&
      proof.checkoutKey === checkoutKey &&
      proof.verifiedAt <= now &&
      isLostCreate(row, proof.verifiedAt)
      ? "pay_expired"
      : null;
  }
  if (row.state !== "pay_parked" || row.sessionId !== proof.sessionId) return null;
  return proof.outcome === "resume_fulfillment" ? "paid_pending" : "pay_expired";
}
