import type { Connection, Pool } from "mysql2/promise";
import type { DiscountRow } from "../packages/discounts/src/catalog";
import { PRO_PRODUCT } from "../apps/web/src/subscriptions/public-offer";

export type CouponSeed = Omit<DiscountRow, "interval"> & { plans?: DiscountRow["interval"][] };

/** Replace the synthetic Pro coupons in a disposable test database. */
export async function seedDiscounts(
  db: Pick<Connection | Pool, "query">,
  merchantAccountId: string,
  coupons: readonly CouponSeed[],
) {
  await db.query("DELETE FROM egghead_Coupon WHERE id LIKE 'local-discount-%'");
  await db.query("DELETE FROM egghead_MerchantCoupon WHERE id LIKE 'local-discount-%'");
  // Several codes can share one Stripe coupon, which has a single row.
  const stripe = new Map(coupons.map((entry) => [entry.coupon, entry]));
  await Promise.all(
    [...stripe.values()].map(({ coupon, selection, amount }) =>
      db.query("INSERT INTO egghead_MerchantCoupon SET ?", {
        id: `local-discount-${coupon}`,
        merchantAccountId,
        identifier: coupon,
        status: 1,
        type: selection === "ppp" ? "ppp" : "special",
        percentageDiscount: "percentOff" in amount ? amount.percentOff / 100 : 0,
        amountDiscount: "amountOffCents" in amount ? amount.amountOffCents : null,
      }),
    ),
  );
  await Promise.all(
    coupons.map(({ selection, coupon, duration, plans, expiresAt }, index) =>
      db.query("INSERT INTO egghead_Coupon SET ?, expires = FROM_UNIXTIME(?)", [
        {
          id: `local-discount-${index}`,
          code: selection.startsWith("coupon:") ? selection.slice("coupon:".length) : null,
          default: selection === "sale",
          merchantCouponId: `local-discount-${coupon}`,
          restrictedToProductId: PRO_PRODUCT,
          status: 1,
          percentageDiscount: 0,
          fields: JSON.stringify({ duration, ...(plans ? { plans } : {}) }),
        },
        expiresAt,
      ]),
    ),
  );
}
