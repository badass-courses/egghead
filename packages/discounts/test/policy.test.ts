import { assert, describe, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { quoteMembership } from "../src/policy";

const plan = {
  productId: "egghead-pro",
  interval: "monthly",
  quantity: 1,
  quotedAtMs: 1000,
} as const;
const coupon = { merchantCouponId: "test-offer", expiresAtMs: null };
const parity = { ...coupon, _tag: "PurchasingPowerParity", country: "IN", percentOff: 75 } as const;
const fixed = { ...coupon, _tag: "FixedAmountCoupon", currency: "usd", amountOffCents: 999 };

describe("individual Pro quotes", () => {
  it("keeps full price until a discount is selected", () => {
    const input = { ...plan, selection: { _tag: "FullPrice" } } as const;
    assert.deepEqual(quoteMembership(input), {
      ...input,
      _tag: "Quoted",
      currency: "usd",
      subtotalCents: 2500,
      discountCents: 0,
      totalCents: 2500,
    });
  });

  it("matches CourseBuilder tiers and preserves cents across billing intervals", () => {
    for (const [country, percentOff, monthly, quarterly, annual] of [
      ["UY", 40, 1500, 4200, 9000],
      ["SK", 45, 1375, 3850, 8250],
      ["TW", 50, 1250, 3500, 7500],
      ["ZA", 55, 1125, 3150, 6750],
      ["ZW", 60, 1000, 2800, 6000],
      ["XK", 65, 875, 2450, 5250],
      ["ZM", 70, 750, 2100, 4500],
      ["IN", 75, 625, 1750, 3750],
    ] as const) {
      for (const [interval, total] of Object.entries({ monthly, quarterly, annual })) {
        const selection = { ...parity, country, percentOff };
        const result = quoteMembership({ ...plan, interval, selection });
        assert("totalCents" in result);
        assert.strictEqual(result.totalCents, total);
        assert.deepEqual(result.selection, selection);
      }
    }
  });

  it("rejects missing or mismatched parity instead of charging full price", () => {
    for (const country of ["US", "ZZ", "TW"]) {
      assert.deepEqual(quoteMembership({ ...plan, selection: { ...parity, country } }), {
        _tag: "ParityUnavailable",
      });
    }
  });

  it("expires the offer at the precise boundary, independent of wall time", () => {
    const selection = { ...fixed, expiresAtMs: 1000 };
    const earlier = quoteMembership({ ...plan, quotedAtMs: 999, selection });
    assert("totalCents" in earlier);
    assert.strictEqual(earlier.totalCents, 1501);
    assert.deepEqual(quoteMembership({ ...plan, selection }), { _tag: "CouponExpired" });
  });

  it.prop(
    "whole percentage discounts conserve the annual price in cents",
    [Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 }))],
    ([percentOff]) => {
      const selection = { ...coupon, _tag: "PercentageCoupon", percentOff };
      const result = quoteMembership({ ...plan, interval: "annual", selection });
      assert("totalCents" in result);
      assert.strictEqual(result.totalCents, (100 - percentOff) * 150);
      assert.strictEqual(result.discountCents + result.totalCents, 15000);
    },
  );

  it("rejects stacking, other products, teams and unsupported amounts", () => {
    for (const input of [
      { ...plan, selection: { ...parity, amountOffCents: 1 } },
      { ...plan, productId: "workshop", selection: fixed },
      { ...plan, quantity: 2, selection: parity },
      { ...plan, selection: { ...fixed, amountOffCents: 1.5 } },
      { ...plan, selection: { ...fixed, currency: "eur" } },
    ])
      assert.deepEqual(quoteMembership(input), { _tag: "InvalidSelection" });
    for (const amountOffCents of [2500, 2501]) {
      assert.deepEqual(quoteMembership({ ...plan, selection: { ...fixed, amountOffCents } }), {
        _tag: "NonPositiveTotal",
      });
    }
  });
});
