import { PRO_PRODUCT } from "@egghead/core/membership-offer";
import { decodeCoupons, type CouponRecord } from "@egghead/discounts/database";
import { and, eq } from "drizzle-orm";
import { getEggheadDatabase } from "../db/adapter";
import { coupon, merchantCoupon } from "../db/schema";

/** Pro offers from the coupon tables. `ignored` hears of each one checkout can't honour. */
export async function loadDiscounts(ignored?: (record: CouponRecord) => void) {
  if (process.env["EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED"] !== "1") return [];
  const records = await getEggheadDatabase()
    .select({
      id: coupon.id,
      code: coupon.code,
      default: coupon.default,
      expires: coupon.expires,
      maxUses: coupon.maxUses,
      fields: coupon.fields,
      type: merchantCoupon.type,
      stripeCoupon: merchantCoupon.identifier,
      percentageDiscount: merchantCoupon.percentageDiscount,
      amountDiscount: merchantCoupon.amountDiscount,
    })
    .from(coupon)
    .innerJoin(merchantCoupon, eq(merchantCoupon.id, coupon.merchantCouponId))
    .where(
      and(
        eq(coupon.restrictedToProductId, PRO_PRODUCT),
        eq(coupon.status, 1),
        eq(merchantCoupon.status, 1),
      ),
    );
  return decodeCoupons(records, ignored);
}
