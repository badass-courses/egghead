import { expect, it } from "vitest";
import { CHECKOUT_SESSION_SECONDS } from "@egghead/core/checkout-session";
import { proSeatCents } from "@egghead/core/membership-offer";
import type { DiscountTerms } from "@egghead/discounts/catalog";
import {
  decideCheckoutReservation,
  readCheckoutReservation,
} from "../../src/subscriptions/checkout-reservation";

for (const interval of ["monthly", "quarterly", "annual"] as const) {
  const subtotal = proSeatCents(interval, 1);
  const terms: DiscountTerms = {
    interval,
    subtotal,
    total: (subtotal * 55) / 100,
    country: "SK",
    selection: "coupon:SAVE",
    coupon: "synthetic",
    amount: { percentOff: 45 },
    duration: { kind: "forever" },
    expiresAt: 1800,
  };
  const input = {
    country: "SK",
    productId: "egghead-pro",
    priceId: "egghead-pro-" + interval,
    quantity: 1,
    current: null,
    token: "original",
    now: 1000,
  };
  function start(discount?: DiscountTerms) {
    const first = decideCheckoutReservation({ ...input, discount });
    if (first.kind !== "replace") throw new Error("Missing reservation");
    const pending = readCheckoutReservation(JSON.parse(JSON.stringify(first.reservation)));
    if (!pending) throw new Error("Invalid reservation");
    const current = { ...pending, sessionId: "previous", sessionExpiresAt: 2000 };
    return { pending, next: { ...input, token: "next", now: 1001, current, discount } };
  }
  it(interval + " preserves full-price reservations and exact retries", () => {
    for (const discount of [undefined, terms]) {
      const { pending, next } = start(discount);
      if (!discount) expect(pending.priceId).toBe(input.priceId);
      for (const current of [pending, next.current])
        expect(decideCheckoutReservation({ ...next, current })).toEqual({
          kind: "reuse",
          reservation: current,
        });
    }
  });
  function change(name: string, before?: DiscountTerms, after?: DiscountTerms) {
    it(interval + " waits for confirmed closure on " + name, () => {
      const { pending, next } = start(before);
      const changed = { ...next, country: after?.country ?? "SK", discount: after };
      expect(decideCheckoutReservation({ ...changed, current: pending }).kind).toBe("pending");
      expect(decideCheckoutReservation(changed)).toEqual({ kind: "expire", sessionId: "previous" });
      expect(
        decideCheckoutReservation({ ...changed, confirmedExpiredSessionId: "other" }).kind,
      ).toBe("expire");
      expect(
        decideCheckoutReservation({ ...changed, confirmedExpiredSessionId: "previous" }),
      ).toMatchObject({ kind: "replace", reservation: { token: "next" } });
    });
  }
  change("add", undefined, terms);
  change("remove", terms);
  change("coupon", terms, { ...terms, coupon: "different" });
  change("PPP", terms, { ...terms, selection: "ppp" });
  change("region", terms, { ...terms, country: "US" });
  change("new total", terms, { ...terms, amount: { percentOff: 50 }, total: subtotal / 2 });
  change("expiry", terms, { ...terms, expiresAt: 1700 });
  change("renewal", terms, { ...terms, duration: { kind: "once" } });
  change(
    "months",
    { ...terms, duration: { kind: "repeating", months: 2 } },
    { ...terms, duration: { kind: "repeating", months: 3 } },
  );
  it(interval + " rejects malformed or expired attempts", () => {
    for (const patch of [
      { now: 1800 },
      { country: "US" },
      { quantity: 2 },
      { productId: "other" },
      { priceId: "other" },
      { discount: { ...terms, total: 0 } },
    ])
      expect(() => decideCheckoutReservation({ ...input, discount: terms, ...patch })).toThrow();
  });
}

it("a new reservation pins its checkout expiry, and an older one never gains it", () => {
  const input = {
    country: "US",
    productId: "egghead-pro",
    priceId: "egghead-pro-annual",
    quantity: 1,
    current: null,
    token: "new",
    now: 1000,
  };
  const fresh = decideCheckoutReservation(input);
  if (fresh.kind !== "replace") throw new Error("Missing reservation");
  expect(fresh.reservation.checkoutExpiresAt).toBe(1000 + CHECKOUT_SESSION_SECONDS);
  // Reserved before the pin existed: reused as it is, so its create replays
  // exactly as first sent.
  const { checkoutExpiresAt: _pinned, ...older } = fresh.reservation;
  const again = decideCheckoutReservation({ ...input, token: "other", now: 1030, current: older });
  expect(again).toEqual({ kind: "reuse", reservation: older });
});
