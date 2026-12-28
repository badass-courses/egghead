import type { ProInterval } from '@egghead/core/membership-offer'

const usedForAnotherRequest = (error: unknown) =>
	error instanceof Error && 'type' in error && error.type === 'StripeIdempotencyError'

/** Open a checkout whose way back to pricing keeps the chosen plan. A release
 * before this one sent the address without it. When web asks again for a page
 * that release opened, Stripe refuses the new request under the same key. Then
 * the old request goes out, exactly as it was, and Stripe returns that page.
 * Both must use one key: that is why there can never be a second page.
 */
export async function openCheckout<Session>(
	interval: ProInterval,
	create: (back: { plan?: ProInterval }) => Promise<Session>
) {
	try {
		return await create({ plan: interval })
	} catch (error) {
		if (!usedForAnotherRequest(error)) throw error
		return create({})
	}
}
