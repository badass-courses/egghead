import { randomUUID } from "node:crypto";
import { quoteTeam, teamOrderKey } from "@egghead/core/team-offer";
import {
  readCheckoutReservation,
  decideCheckoutReservation,
} from "../../src/subscriptions/checkout-reservation";
import { expect, it } from "vitest";
import {
  paymentMirror,
  reviewedPaymentState,
  canReplayCreate,
  isLostCreate,
  lostCreateCutoffs,
  PINNED_EXPIRY_MARGIN_MS,
  observedState,
  pinPaymentOrder,
  readPaymentPin,
} from "../../src/subscriptions/team-attempt";

const context = { mode: "test", country: "US", pinnedPrice: "price_" + "a".repeat(249) } as const;
const individual = {
  kind: "individual",
  interval: "monthly",
  ...context,
  totalCents: 2000,
  discountKey: "d".repeat(64),
} as const;
const id = randomUUID();
function teamPin() {
  const quote = quoteTeam({ interval: "annual", quantity: 5 }, context);
  if (!quote) throw new Error("Expected team quote");
  const pin = pinPaymentOrder({ kind: "team", quote }, id);
  return { quote, pin };
}

it("retains canonical terms and the Slice 1 order key within the existing ASCII column", () => {
  const { quote, pin } = teamPin();
  expect(pin.order).toEqual(quote);
  expect(pin.orderKey).toBe(teamOrderKey(quote));
  for (const saved of [pin, pinPaymentOrder(individual, id)]) {
    expect(Buffer.byteLength(saved.raw)).toBeLessThanOrEqual(512);
    expect(readPaymentPin(saved.raw)).toEqual(saved);
  }
  expect(() => readPaymentPin(JSON.stringify({ priceId: "legacy", country: "US" }))).toThrow();
  expect(() => readPaymentPin(pin.raw.replace("[1,", "[2,"))).toThrow();
  expect(() => readPaymentPin(pin.raw.replace("71000", "72000"))).toThrow();
  expect(() =>
    pinPaymentOrder({ ...individual, pinnedPrice: context.pinnedPrice + "a" }, id),
  ).toThrow();
});

it("binds individual discount terms independently of the attempt UUID", () => {
  const pin = pinPaymentOrder(individual, id);
  expect(pinPaymentOrder(individual, randomUUID()).orderKey).toBe(pin.orderKey);
  for (const change of [
    { discountKey: "e".repeat(64) },
    { totalCents: 2100 },
    { country: "CA" },
    { mode: "live" as const },
  ])
    expect(pinPaymentOrder({ ...individual, ...change }, id).orderKey).not.toBe(pin.orderKey);
  expect(() => pinPaymentOrder({ ...individual, discountKey: null }, id)).toThrow();
  expect(() => pinPaymentOrder({ ...individual, totalCents: 2500 }, id)).toThrow();
});

it("never replays outside the safe create window", () => {
  const start = new Date(0);
  const limit = 23 * 3600000;
  expect(canReplayCreate(start, new Date(limit - 1))).toBe(true);
  expect(canReplayCreate(start, new Date(limit))).toBe(false);
  expect(canReplayCreate(start, new Date(-1))).toBe(false);
  expect(canReplayCreate(null, start)).toBe(false);
});

it("requires the exact order, line, amount and stamps even for expiry", () => {
  const { pin } = teamPin();
  const proof = {
    status: "expired",
    paymentStatus: "unpaid",
    sessionId: "cs_test_example",
    attemptId: id,
    orderKey: pin.orderKey,
    ...context,
    quantity: 5,
    totalCents: 71000,
    currency: "usd",
  } as const;
  expect(observedState(pin, proof)).toBe("pay_expired");
  for (const change of [
    { attemptId: randomUUID() },
    { orderKey: "wrong" },
    { quantity: 1 },
    { totalCents: 1 },
    { currency: "eur" },
    { pinnedPrice: "price_other" },
    { mode: "live" as const },
    { sessionId: "" },
    { paymentStatus: "no_payment_required" as const },
  ])
    expect(observedState(pin, { ...proof, ...change })).toBeNull();
  expect(observedState(pin, { ...proof, status: "complete", paymentStatus: "paid" })).toBe(
    "paid_pending",
  );
  // A finished session that nobody has paid for is not a payment.
  for (const paymentStatus of ["unpaid", "no_payment_required"] as const)
    expect(observedState(pin, { ...proof, status: "complete", paymentStatus })).toBeNull();
});

it("leaves even a legacy signed-in reader pending until the mirror is removed", () => {
  const current = readCheckoutReservation(paymentMirror(id));
  expect(
    decideCheckoutReservation({
      current,
      country: "US",
      now: 2000000000,
      productId: "egghead-pro",
      priceId: "egghead-pro-monthly",
      quantity: 1,
      token: randomUUID(),
    }),
  ).toEqual({ kind: "pending" });
});

it("refuses extraneous quantity or discount input instead of discarding it", () => {
  const wrongSingle = { ...individual, quantity: 5 };
  const wrongTeam = {
    kind: "team" as const,
    quote: teamPin().quote,
    discountKey: individual.discountKey,
  };
  expect(() => pinPaymentOrder(wrongSingle, id)).toThrow();
  expect(() => pinPaymentOrder(wrongTeam, id)).toThrow();
});

it("requires post-window Stripe proof for this exact checkout key", () => {
  const row = {
    state: "pay_opening",
    sessionId: null,
    attemptStartedAt: new Date(0),
    sessionExpiresAt: null,
  };
  const now = new Date(23 * 3600000);
  const proof = {
    outcome: "no_session_created",
    reviewer: "ops",
    reason: "case_42",
    checkoutKey: "key",
    verifiedAt: now,
  } as const;
  expect(reviewedPaymentState(row, "key", proof, now)).toBe("pay_expired");
  for (const change of [
    { checkoutKey: "other" },
    { verifiedAt: new Date(1) },
    { verifiedAt: new Date(now.getTime() + 1) },
  ])
    expect(reviewedPaymentState(row, "key", { ...proof, ...change }, now)).toBeNull();
  for (const change of [
    { sessionId: "session" },
    { attemptStartedAt: null },
    { state: "pay_open" },
  ])
    expect(reviewedPaymentState({ ...row, ...change }, "key", proof, now)).toBeNull();
});
it("resolves a pinned create with no session 5 minutes after its pinned expiry, not before", () => {
  const pinnedAt = new Date("2026-12-25T12:00:00.000Z");
  const expiry = new Date(pinnedAt.getTime() + 35 * 60_000);
  const row = {
    state: "pay_opening",
    sessionId: null,
    attemptStartedAt: pinnedAt,
    sessionExpiresAt: expiry,
  };
  const due = new Date(expiry.getTime() + PINNED_EXPIRY_MARGIN_MS);
  const proof = {
    outcome: "no_session_created",
    reviewer: "ops",
    reason: "case_43",
    checkoutKey: "key",
    verifiedAt: due,
  } as const;
  expect(PINNED_EXPIRY_MARGIN_MS).toBe(5 * 60_000);
  expect(reviewedPaymentState(row, "key", proof, due)).toBe("pay_expired");
  // A list taken a millisecond early proves nothing, even if checked later.
  const early = new Date(due.getTime() - 1);
  expect(reviewedPaymentState(row, "key", { ...proof, verifiedAt: early }, due)).toBeNull();
  // Without a pinned expiry, the same row still waits the 23 hours.
  expect(reviewedPaymentState({ ...row, sessionExpiresAt: null }, "key", proof, due)).toBeNull();
  for (const change of [{ sessionId: "session" }, { state: "pay_open" }])
    expect(reviewedPaymentState({ ...row, ...change }, "key", proof, due)).toBeNull();
});
const late = (ms: number) => new Date(ms + 1);
it("counts a create as lost at whichever cutoff comes first", () => {
  const at = new Date("2026-12-26T12:00:00.000Z");
  const { startedBy, expiredBy } = lostCreateCutoffs(at);
  expect(at.getTime() - startedBy.getTime()).toBe(23 * 3600000);
  expect(at.getTime() - expiredBy.getTime()).toBe(5 * 60_000);
  expect(isLostCreate({ attemptStartedAt: startedBy, sessionExpiresAt: null }, at)).toBe(true);
  expect(
    isLostCreate({ attemptStartedAt: late(startedBy.getTime()), sessionExpiresAt: null }, at),
  ).toBe(false);
  expect(isLostCreate({ attemptStartedAt: at, sessionExpiresAt: expiredBy }, at)).toBe(true);
  expect(
    isLostCreate({ attemptStartedAt: at, sessionExpiresAt: late(expiredBy.getTime()) }, at),
  ).toBe(false);
  expect(isLostCreate({ attemptStartedAt: null, sessionExpiresAt: null }, at)).toBe(false);
});
it("resumes only the reviewed parked session and rejects missing audit codes", () => {
  const row = {
    state: "pay_parked",
    sessionId: "session",
    attemptStartedAt: new Date(0),
    sessionExpiresAt: null,
  };
  const proof = {
    outcome: "resume_fulfillment",
    sessionId: "session",
    reviewer: "ops",
    reason: "case_42",
  } as const;
  expect(reviewedPaymentState(row, "key", proof, new Date())).toBe("paid_pending");
  for (const change of [{ sessionId: "other" }, { reviewer: "" }, { reason: "" }])
    expect(reviewedPaymentState(row, "key", { ...proof, ...change }, new Date())).toBeNull();
});
