import { PRO_PRODUCT } from '@egghead/core/membership-offer'
import { decodeCoupons } from '@egghead/discounts/database'
import { and, eq } from 'drizzle-orm'

/** Pro offers from the coupon tables, read only. Web runs the same query.
 * Loaded on demand: requests without a discount never open the database. */
export async function membershipDiscounts() {
	const { db } = await import('@/db')
	const { coupon, merchantCoupon } = await import('@/db/schema')
	const records = await db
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
				eq(merchantCoupon.status, 1)
			)
		)
	return decodeCoupons(records)
}
