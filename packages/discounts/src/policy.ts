import { getPPPDiscountPercent } from "@coursebuilder/commerce/parity-coupon";
import { proSeatCents } from "@egghead/core/membership-offer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { QuoteInput, Selection } from "./contracts";

const decode = Schema.decodeUnknownOption(QuoteInput, { onExcessProperty: "error" });

/** Pure quote for an individual Pro offer. The server supplies the clock,
 * country and resolved coupon. This decision does not authorize payment. */
export function quoteMembership(input: unknown, stage: "checkout" | "fulfillment" = "checkout") {
  const parsed = decode(input);
  if (Option.isNone(parsed)) return { _tag: "InvalidSelection" } as const;

  const offer = parsed.value;
  const { selection, interval, quotedAtMs } = offer;
  const subtotalCents = proSeatCents(interval, 1);
  if (
    "expiresAtMs" in selection &&
    selection.expiresAtMs !== null &&
    selection.expiresAtMs <= quotedAtMs
  )
    return { _tag: "CouponExpired" } as const;

  function quote(discountCents: number) {
    // Membership fulfillment currently requires a positive paid total.
    if (discountCents >= subtotalCents) return { _tag: "NonPositiveTotal" } as const;
    // Below the USD card minimum Stripe can roll the balance forward,
    // leaving no charge to fulfill or receipt on the first invoice.
    if (stage === "checkout" && subtotalCents - discountCents < 50)
      return { _tag: "BelowCardMinimum" } as const;
    return {
      _tag: "Quoted",
      ...offer,
      currency: "usd",
      subtotalCents,
      discountCents,
      totalCents: subtotalCents - discountCents,
    } as const;
  }

  const percentage = (percent: number) => quote((subtotalCents * percent) / 100);
  return Selection.match(selection, {
    FullPrice: () => quote(0),
    FixedAmountCoupon: (coupon) => quote(coupon.amountOffCents),
    PercentageCoupon: (coupon) => percentage(coupon.percentOff),
    PurchasingPowerParity: (coupon) =>
      // The regional rate may change after payment. Delivery still verifies the
      // stamped percentage against the original invoice and coupon.
      stage === "fulfillment" ||
      Math.round(getPPPDiscountPercent(coupon.country) * 100) === coupon.percentOff
        ? percentage(coupon.percentOff)
        : ({ _tag: "ParityUnavailable" } as const),
  });
}
