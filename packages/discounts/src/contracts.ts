import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import * as Schema from "effect/Schema";

const coupon = {
  merchantCouponId: Schema.NonEmptyString.check(Schema.isTrimmed()),
  expiresAtMs: Schema.NullOr(Schema.Int),
};

// The caller resolves one applicable Pro coupon from trusted catalog data.
// A promotion code or a browser-supplied amount is never a catalog lookup.
export const Selection = Schema.TaggedUnion({
  FullPrice: {},
  PurchasingPowerParity: {
    ...coupon,
    country: Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/)),
    percentOff: Schema.Literals([40, 45, 50, 55, 60, 65, 70, 75]),
  },
  PercentageCoupon: {
    ...coupon,
    percentOff: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
  },
  FixedAmountCoupon: {
    ...coupon,
    currency: Schema.Literal("usd"),
    amountOffCents: Schema.Int.check(Schema.isGreaterThan(0)),
  },
});

export const QuoteInput = Schema.Struct({
  productId: Schema.Literal(PRO_PRODUCT),
  interval: Schema.Literals(["monthly", "quarterly", "annual"]),
  quantity: Schema.Literal(1),
  quotedAtMs: Schema.Int,
  selection: Selection,
});
export type QuoteInput = typeof QuoteInput.Type;
