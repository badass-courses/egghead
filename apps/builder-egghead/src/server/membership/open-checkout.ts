import type { ProInterval } from '@egghead/core/membership-offer'

const usedForAnotherRequest = (error: unknown) =>
	error instanceof Error && 'type' in error && error.type === 'StripeIdempotencyError'

/** What of a page's addresses can differ between two requests for it. */
export type WayBack = { plan?: ProInterval; returnTo?: string | undefined }

/** Open a checkout whose way back to pricing keeps the chosen plan. When web asks
 * again for a page that was opened with another way back, Stripe refuses the new
 * request under the same key. Then the first request goes out, exactly as it was,
 * and Stripe returns that page. Both must use one key: that is why there can never
 * be a second page.
 *
 * `before` says how the first request differed, or null if nobody can tell; then
 * nothing more is sent. By default it is a request from a release that didn't name
 * the plan.
 */
export async function openCheckout<Session>(
	interval: ProInterval,
	create: (back: WayBack) => Promise<Session>,
	before: () => Promise<WayBack | null> = async () => ({})
) {
	try {
		return await create({ plan: interval })
	} catch (error) {
		if (!usedForAnotherRequest(error)) throw error
		const back = await before()
		if (!back) throw error
		return create(back)
	}
}
