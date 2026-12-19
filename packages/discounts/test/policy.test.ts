import { expect, it } from "@effect/vitest";
import { quoteMembership } from "../src/policy";

const plan = { productId: "egghead-pro", interval: "monthly", quantity: 1, quotedAtMs: 1000 };
const coupon = { merchantCouponId: "test-offer", expiresAtMs: null };
const parity = { ...coupon, _tag: "PurchasingPowerParity", country: "SK", percentOff: 45 };
const fixed = { ...coupon, _tag: "FixedAmountCoupon", currency: "usd", amountOffCents: 999 };

it("quotes monthly Pro at full price without an offer", () => {
  const input = { ...plan, selection: { _tag: "FullPrice" } };
  expect(quoteMembership(input)).toEqual({
    ...input,
    _tag: "Quoted",
    currency: "usd",
    subtotalCents: 2500,
    discountCents: 0,
    totalCents: 2500,
  });
});

it("applies a percentage to the annual price", () => {
  const selection = { ...coupon, _tag: "PercentageCoupon", percentOff: 17 };
  expect(quoteMembership({ ...plan, interval: "annual", selection })).toMatchObject({
    _tag: "Quoted",
    discountCents: 2550,
    totalCents: 12450,
  });
});

it("honors the CourseBuilder rate only for a matching country", () => {
  expect(quoteMembership({ ...plan, interval: "quarterly", selection: parity })).toMatchObject({
    _tag: "Quoted",
    selection: parity,
    totalCents: 3850,
  });
  for (const country of ["US", "IN"]) {
    expect(quoteMembership({ ...plan, selection: { ...parity, country } })).toEqual({
      _tag: "ParityUnavailable",
    });
  }
});

it("applies fixed cents only before expiry", () => {
  const selection = { ...fixed, expiresAtMs: 1000 };
  expect(quoteMembership({ ...plan, quotedAtMs: 999, selection })).toMatchObject({
    _tag: "Quoted",
    totalCents: 1501,
  });
  for (const quotedAtMs of [1000, 1001]) {
    expect(quoteMembership({ ...plan, quotedAtMs, selection })).toEqual({ _tag: "CouponExpired" });
  }
});

it("requires a positive paid balance", () => {
  for (const amountOffCents of [2500, 2501]) {
    expect(quoteMembership({ ...plan, selection: { ...fixed, amountOffCents } })).toEqual({
      _tag: "NonPositiveTotal",
    });
  }
});

it("rejects stacking, other products, teams and unsupported amounts", () => {
  for (const input of [
    { ...plan, selection: { ...parity, amountOffCents: 1 } },
    { ...plan, productId: "workshop", selection: fixed },
    { ...plan, quantity: 2, selection: parity },
    { ...plan, selection: { ...fixed, amountOffCents: 1.5 } },
    { ...plan, selection: { ...fixed, currency: "eur" } },
  ]) {
    expect(quoteMembership(input)).toEqual({ _tag: "InvalidSelection" });
  }
});
