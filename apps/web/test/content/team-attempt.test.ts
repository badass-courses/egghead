import { randomUUID } from "node:crypto";
import { quoteTeam, teamOrderKey } from "@egghead/core/team-offer";
import {
  readCheckoutReservation,
  decideCheckoutReservation,
} from "../../src/subscriptions/checkout-reservation";
import { expect, it } from "vitest";
import {
  paymentMirror,
  canReplayCreate,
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
  expect(observedState(pin, { ...proof, status: "complete" })).toBe("paid_pending");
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
