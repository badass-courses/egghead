import { expect, it } from 'vitest'
import {
	apex,
	apexLive,
	apexProfile,
	fixture,
	id,
	intentId,
	live,
	sale,
	signup,
	signupFixture,
	signupLive,
} from './membership-fixtures'

// Back on Stripe's page leads to pricing with the chosen plan. An order that an
// earlier release opened has the address without the plan, and must still open.
const before = 'https://egghead-web.vercel.app/pricing?checkout=individual&cancelled=1'
const now = 'https://egghead-web.vercel.app/pricing?checkout=individual&plan=annual&cancelled=1'
const stripeError = (type: string) => Object.assign(new Error('synthetic'), { type })

type Order = { cancel_url: string }
/** Stripe's memory of a key: the same request gets the same page, any other an error. */
function remembering(session: object) {
	const orders = new Map<string, string>()
	return {
		orders,
		open: async (order: Order, { idempotencyKey }: { idempotencyKey: string }) => {
			const known = orders.get(idempotencyKey)
			if (known !== undefined && known !== JSON.stringify(order)) throw stripeError('StripeIdempotencyError')
			orders.set(idempotencyKey, JSON.stringify(order))
			return session
		},
	}
}

function signedIn() {
	const f = fixture()
	return {
		open: f.open,
		session: f.session,
		order: f.order,
		key: 'egghead-subscription-checkout:' + id,
		send: () => f.send(sale, live),
	}
}
function signedOut() {
	const f = signupFixture()
	return {
		open: f.open,
		session: f.signupSession,
		order: f.params,
		key: `egghead-signup-checkout:${intentId}:${signup.attempt}`,
		send: () => f.send(signup, signupLive),
	}
}

it.each([
	['signed in', signedIn],
	['signed out', signedOut],
] as const)('opens the page an earlier release opened, %s', async (_who, buyer) => {
	const f = buyer()
	const stripe = remembering(f.session)
	const old = { ...f.order, cancel_url: before }
	stripe.orders.set(f.key, JSON.stringify(old))
	f.open.mockImplementation(stripe.open)
	const reply = await f.send()
	expect(reply.status).toBe(200)
	expect(await reply.json()).toMatchObject({ id: f.session.id, url: f.session.url })
	// The old request goes out exactly as it was, and under the same key.
	expect(f.open.mock.calls).toStrictEqual([
		[{ ...f.order, cancel_url: now }, { idempotencyKey: f.key }],
		[old, { idempotencyKey: f.key }],
	])
	expect(stripe.orders).toEqual(new Map([[f.key, JSON.stringify(old)]]))
})

it.each([
	['signed in', signedIn],
	['signed out', signedOut],
] as const)('asks once for a new page, and gets it again on a replay, %s', async (_who, buyer) => {
	const f = buyer()
	const stripe = remembering(f.session)
	f.open.mockImplementation(stripe.open)
	expect((await f.send()).status).toBe(200)
	expect((await f.send()).status).toBe(200)
	expect(f.open.mock.calls.map(([order]) => order.cancel_url)).toEqual([now, now])
	expect(stripe.orders.size).toBe(1)
})

it.each([
	['signed in', signedIn],
	['signed out', signedOut],
] as const)('hands out no page when Stripe refuses both requests, %s', async (_who, buyer) => {
	const f = buyer()
	const stripe = remembering(f.session)
	const other = JSON.stringify({ ...f.order, line_items: [] })
	stripe.orders.set(f.key, other)
	f.open.mockImplementation(stripe.open)
	expect((await f.send()).status).toBe(503)
	expect(f.open).toHaveBeenCalledTimes(2)
	expect(stripe.orders.get(f.key)).toBe(other)
})

it.each([
	['signed in', signedIn],
	['signed out', signedOut],
] as const)('sends the old request for no other error, %s', async (_who, buyer) => {
	const f = buyer()
	const errors = [
		stripeError('StripeInvalidRequestError'),
		stripeError('StripeConnectionError'),
		new Error('StripeIdempotencyError'),
	]
	for (const [at, error] of errors.entries()) {
		f.open.mockRejectedValueOnce(error)
		expect((await f.send()).status).toBe(503)
		expect(f.open).toHaveBeenCalledTimes(at + 1)
	}
})

it('names the plan that was bought, on either site and beside a lesson to return to', async () => {
	for (const interval of ['annual', 'quarterly', 'monthly'] as const) {
		const plan = { priceId: 'egghead-pro-' + interval, stripePriceId: 'price_' + interval }
		const f = fixture(interval)
		f.getProfile.mockResolvedValue(apexProfile)
		const request = { ...sale, ...plan, apex: true, returnTo: '/lessons/intro~123' }
		expect((await f.send(request, apexLive)).status).toBe(200)
		expect(f.open.mock.calls[0]?.[0].cancel_url).toBe(
			`${apex}/pricing?checkout=individual&plan=${interval}&cancelled=1&returnTo=%2Flessons%2Fintro~123`
		)
	}
})
