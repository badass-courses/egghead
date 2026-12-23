import { drizzle } from 'drizzle-orm/mysql-proxy'
import { expect, it, vi } from 'vitest'

const query = vi.hoisted(() => {
	// Table names take this prefix when the schema loads.
	vi.stubEnv('NEXT_PUBLIC_APP_NAME', 'egghead')
	return vi.fn()
})
vi.mock('@/db', () => ({ db: drizzle(query) }))
import { membershipDiscounts } from '@/server/membership/discounts'

it('reads only active Pro coupons and decodes the driver row', async () => {
	query.mockResolvedValue({
		rows: [['row', 'SAVE', 0, '2030-01-01 00:00:00.000', -1, { plans: ['annual'] }, 'special', 'synthetic', '0.20', null]],
	})
	expect(await membershipDiscounts()).toEqual([
		{
			selection: 'coupon:SAVE',
			interval: 'annual',
			coupon: 'synthetic',
			amount: { percentOff: 20 },
			duration: { kind: 'once' },
			expiresAt: Date.UTC(2030, 0, 1) / 1000,
		},
	])
	const [sql, params] = query.mock.calls[0] ?? []
	expect(sql).toMatch(/^select .* from `egghead_Coupon` inner join `egghead_MerchantCoupon`/)
	expect(sql).toMatch(/`restrictedToProductId` = \? and `egghead_Coupon`\.`status` = \? and `egghead_MerchantCoupon`\.`status` = \?/)
	expect(params).toEqual(['egghead-pro', 1, 1])
})
