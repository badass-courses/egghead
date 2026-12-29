import { isDeepStrictEqual } from 'node:util'
import { CHECKOUT_SESSION_SECONDS } from '@egghead/core/checkout-session'
import { discountQuery } from '@egghead/core/membership-offer'
import { discountKey, resolveDiscount } from '@egghead/discounts/catalog'
import { expect, it } from 'vitest'
import { z } from 'zod'
import {
	apex,
	apexLive,
	apexProfile,
	fixture,
	guest,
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
const now = 'https://egghead-web.vercel.app/pricing?checkout=individual&plan=annual&cancelled=1'
const stripeError = (type: string, more: object = {}) => Object.assign(new Error('synthetic'), { type, ...more })

/** Stripe's memory of a key: the same request gets the same page, any other an error. */
function remembering(session: object) {
	const orders = new Map<string, unknown>()
	return {
		orders,
		open: async (order: object, { idempotencyKey }: { idempotencyKey: string }) => {
			if (orders.has(idempotencyKey) && !isDeepStrictEqual(orders.get(idempotencyKey), order))
				throw stripeError('StripeIdempotencyError')
			orders.set(idempotencyKey, order)
			return session
		},
	}
}

function signedIn() {
	const f = fixture()
	return {
		open: f.open,
		pages: f.pages,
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
		pages: f.pages,
		session: f.signupSession,
		order: f.params,
		key: `egghead-signup-checkout:${intentId}:${signup.attempt}`,
		send: () => f.send(signup, signupLive),
	}
}

// What the release before this one sent, copied from its own requests. Never build
// these from today's code: Stripe knows only the exact old ones.
const cardOnly = {
	mode: 'subscription',
	payment_method_types: ['card'],
	line_items: [{ price: 'price_annual', quantity: 1 }],
}
const oldUserTags = {
	site: 'egghead.io',
	country: 'US',
	productId: 'egghead-pro',
	priceId: 'egghead-pro-annual',
	userId: 'user_synthetic',
	organizationId: 'egghead-personal-org:synthetic',
	bulk: 'false',
	egghead_owner: 'cb',
	egghead_checkout: 'membership-v1',
	egghead_checkout_id: '0171fbbe-645d-44b0-b159-eea87485c685',
}
const oldGuestTags = {
	site: 'egghead.io',
	country: 'US',
	productId: 'egghead-pro',
	priceId: 'egghead-pro-annual',
	stripePriceId: 'price_annual',
	bulk: 'false',
	egghead_owner: 'cb',
	egghead_checkout: 'membership-v1',
	egghead_checkout_id: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
	signup: 'native',
	signup_intent_id: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
}
const oldDiscount = {
	egghead_discount:
		'{"selection":"sale","interval":"annual","coupon":"synthetic","expiresAt":null,"duration":{"kind":"repeating","months":15},"amount":{"percentOff":20},"country":"US","subtotal":15000,"total":12000}',
}
const discountRow = {
	selection: 'sale',
	interval: 'annual',
	coupon: 'synthetic',
	amount: { percentOff: 20 },
	duration: { kind: 'repeating', months: 15 },
	expiresAt: null,
}
const discountLive = {
	...apexLive,
	EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: '1',
	EGGHEAD_PRO_DISCOUNTS: JSON.stringify([discountRow]),
}
const coupon = {
	id: 'synthetic',
	valid: true,
	livemode: true,
	redeem_by: null,
	amount_off: null,
	currency: null,
	percent_off: 20,
	duration: 'repeating',
	duration_in_months: 15,
}
/** Everything a request can carry: a discount, an expiry, the live site, and signed in
 * also a lesson to return to and an old-site plan that is over. */
function everything(base: ReturnType<typeof signedIn> | ReturnType<typeof signedOut>, request: object, back: string) {
	const f = fixture()
	const guestOrder = base.session.customer === guest.id
	f.getProfile.mockResolvedValue(apexProfile)
	f.readCoupon.mockResolvedValue(coupon)
	if (guestOrder) {
		f.createCustomer.mockResolvedValue({ ...guest, balance: 0 })
		f.readCustomer.mockResolvedValue({ ...guest, balance: 0 })
	}
	const terms = resolveDiscount('sale', 'annual', 'US', discountLive)
	if (!terms) throw new Error('Missing discount')
	const expiresAt = Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_SECONDS
	const session = {
		...base.session,
		created: 1234,
		expires_at: expiresAt,
		payment_method_types: ['card'],
		metadata: {
			...(guestOrder ? { ...oldGuestTags, signup_attempt: '2' } : { ...oldUserTags, egghead_lapsed_returner: '1' }),
			...oldDiscount,
		},
		amount_subtotal: 15000,
		amount_total: 12000,
		total_details: { amount_discount: 3000, amount_tax: 0 },
	}
	const discount = { selection: 'sale', key: discountKey(terms) }
	return {
		open: f.open,
		pages: f.pages,
		readCoupon: f.readCoupon,
		session,
		key: base.key,
		expiresAt,
		back: apex + '/pricing?checkout=individual&plan=annual&cancelled=1' + back,
		send: (more: object = {}, env: typeof discountLive = discountLive) =>
			f.send({ ...request, apex: true, discount, expiresAt, ...more }, env),
	}
}
const returnTo = '&returnTo=%2Flessons%2Fintro~123'
/** An order with a coupon or the regional price, at a Stripe that remembers its keys. */
function discounted(
	base: ReturnType<typeof signedIn> | ReturnType<typeof signedOut>,
	request: object,
	{ selection, country }: { selection: string; country: string }
) {
	const f = everything(base, request, '')
	const amount = { percentOff: 45 }
	const row = { ...discountRow, selection, amount, duration: { kind: 'forever' } }
	const env = { ...discountLive, EGGHEAD_PRO_DISCOUNTS: JSON.stringify([row]) }
	const terms = resolveDiscount(selection, 'annual', country, env)
	if (!terms) throw new Error('Missing discount')
	const more = { country, egghead_discount: JSON.stringify(terms) }
	const session = {
		...f.session,
		metadata: { ...f.session.metadata, ...more },
		amount_total: terms.total,
		total_details: { amount_discount: terms.subtotal - terms.total, amount_tax: 0 },
	}
	if (base.session.customer !== guest.id) Reflect.deleteProperty(session.metadata, 'egghead_lapsed_returner')
	f.readCoupon.mockResolvedValue({ ...coupon, percent_off: 45, duration: 'forever', duration_in_months: null })
	const stripe = remembering(session)
	f.open.mockImplementation(stripe.open)
	f.pages.mockImplementation(async () => ({
		data: [...stripe.orders.values()].map((order) => ({ ...session, ...(order as object) })),
		has_more: false,
	}))
	const ours = { country, discount: { selection, key: discountKey(terms) } }
	return {
		...f,
		stripe,
		send: (request: object = {}) => f.send({ ...ours, ...request }, env),
		orders: () => f.open.mock.calls.map(([order]) => order),
	}
}

it.each([
	[
		'signed in',
		() => ({ ...signedIn(), expiresAt: 0, back: now }),
		() => ({
			...cardOnly,
			customer: 'cus_synthetic',
			client_reference_id: 'user_synthetic',
			metadata: oldUserTags,
			subscription_data: { metadata: oldUserTags },
			success_url: 'https://egghead-web.vercel.app/thanks/subscription?session_id={CHECKOUT_SESSION_ID}',
			cancel_url: 'https://egghead-web.vercel.app/pricing?checkout=individual&cancelled=1',
		}),
	],
	[
		'signed out',
		() => ({ ...signedOut(), expiresAt: 0, back: now }),
		() => ({
			...cardOnly,
			customer: 'cus_guest',
			client_reference_id: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
			metadata: oldGuestTags,
			subscription_data: { metadata: oldGuestTags },
			success_url: 'https://egghead-web.vercel.app/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
			cancel_url: 'https://egghead-web.vercel.app/pricing?checkout=individual&cancelled=1',
		}),
	],
	[
		'signed in, with everything a request can carry',
		() => everything(signedIn(), { ...sale, returnTo: '/lessons/intro~123', lapsedReturner: true }, returnTo),
		(expiresAt: number) => ({
			...cardOnly,
			expires_at: expiresAt,
			discounts: [{ coupon: 'synthetic' }],
			customer: 'cus_synthetic',
			client_reference_id: 'user_synthetic',
			metadata: { ...oldUserTags, ...oldDiscount, egghead_lapsed_returner: '1' },
			subscription_data: { metadata: { ...oldUserTags, ...oldDiscount } },
			success_url:
				'https://egghead.io/thanks/subscription?session_id={CHECKOUT_SESSION_ID}&returnTo=%2Flessons%2Fintro~123',
			cancel_url: 'https://egghead.io/pricing?checkout=individual&cancelled=1&returnTo=%2Flessons%2Fintro~123',
		}),
	],
	[
		'signed out, with everything a request can carry',
		() => everything(signedOut(), signup, ''),
		(expiresAt: number) => ({
			...cardOnly,
			expires_at: expiresAt,
			discounts: [{ coupon: 'synthetic' }],
			customer: 'cus_guest',
			client_reference_id: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
			metadata: { ...oldGuestTags, signup_attempt: '2', ...oldDiscount },
			subscription_data: { metadata: { ...oldGuestTags, signup_attempt: '2', ...oldDiscount } },
			success_url: 'https://egghead.io/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
			cancel_url: 'https://egghead.io/pricing?checkout=individual&cancelled=1',
		}),
	],
] as const)('opens the page an earlier release opened, %s', async (_who, buyer, order) => {
	const f = buyer()
	const old = order(f.expiresAt)
	const stripe = remembering(f.session)
	stripe.orders.set(f.key, old)
	f.open.mockImplementation(stripe.open)
	f.pages.mockResolvedValue({ data: [{ ...f.session, cancel_url: old.cancel_url }], has_more: false })
	const reply = await f.send()
	expect(reply.status).toBe(200)
	expect(await reply.json()).toMatchObject({ id: f.session.id, url: f.session.url })
	// The old request goes out exactly as it was, and under the same key.
	expect(f.open.mock.calls).toStrictEqual([
		[{ ...old, cancel_url: f.back }, { idempotencyKey: f.key }],
		[old, { idempotencyKey: f.key }],
	])
	expect(stripe.orders).toEqual(new Map([[f.key, old]]))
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
	const other = { ...f.order, line_items: [] }
	stripe.orders.set(f.key, other)
	f.open.mockImplementation(stripe.open)
	f.pages.mockResolvedValue({ data: [{ ...f.session, cancel_url: now }], has_more: false })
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
		// The first request with this key is still running at Stripe.
		stripeError('StripeInvalidRequestError', { code: 'idempotency_key_in_use', statusCode: 409 }),
		stripeError('StripeConnectionError'),
		new Error('StripeIdempotencyError'),
	]
	for (const [at, error] of errors.entries()) {
		f.open.mockRejectedValueOnce(error)
		expect((await f.send()).status).toBe(503)
		expect(f.open).toHaveBeenCalledTimes(at + 1)
	}
})

it('names the plan that was bought, on either site, signed out too, and beside a lesson to return to', async () => {
	for (const interval of ['annual', 'quarterly', 'monthly'] as const) {
		const plan = { priceId: 'egghead-pro-' + interval, stripePriceId: 'price_' + interval }
		const f = fixture(interval)
		f.getProfile.mockResolvedValue(apexProfile)
		const request = { ...sale, ...plan, apex: true, returnTo: '/lessons/intro~123' }
		expect((await f.send(request, apexLive)).status).toBe(200)
		expect(f.open.mock.calls[0]?.[0].cancel_url).toBe(
			`${apex}/pricing?checkout=individual&plan=${interval}&cancelled=1&returnTo=%2Flessons%2Fintro~123`
		)
		const signedOutPlan = signupFixture(interval)
		expect((await signedOutPlan.send({ ...signup, ...plan }, signupLive)).status).toBe(200)
		expect(signedOutPlan.open.mock.calls[0]?.[0].cancel_url).toBe(
			`https://egghead-web.vercel.app/pricing?checkout=individual&plan=${interval}&cancelled=1`
		)
	}
})

/** A signed-out buyer at a Stripe that remembers its keys and lists its pages. */
function guestBuyer() {
	const f = signupFixture()
	const stripe = remembering(f.signupSession)
	f.open.mockImplementation(stripe.open)
	f.pages.mockImplementation(async () => ({
		data: [...stripe.orders.values()].map((order) => ({ ...f.signupSession, ...(order as object) })),
		has_more: false,
	}))
	const send = (more: object = {}) => f.send({ ...signup, ...more }, signupLive)
	const orders = () => f.open.mock.calls.map(([order]) => order)
	return { ...f, stripe, send, orders, key: `egghead-signup-checkout:${intentId}:${signup.attempt}` }
}
const guestTags = JSON.stringify(oldGuestTags)
// Every byte of the request before this field existed. Stripe compares a repeat with it.
const withoutLesson = `{"mode":"subscription","payment_method_types":["card"],"line_items":[{"price":"price_annual","quantity":1}],"customer":"cus_guest","client_reference_id":"${intentId}","metadata":${guestTags},"subscription_data":{"metadata":${guestTags}},"success_url":"https://egghead-web.vercel.app/signup/thanks?session_id={CHECKOUT_SESSION_ID}","cancel_url":"${now}"}`

it.each([
	['no lesson', {}],
	['another site', { returnTo: '//example.invalid/lessons/intro' }],
	['a page that is no lesson', { returnTo: '/profile' }],
	['a lesson with a query', { returnTo: '/lessons/intro?next=/profile' }],
	['nothing in it', { returnTo: '' }],
	['a null', { returnTo: null }],
	['a number', { returnTo: 5 }],
	['two lessons', { returnTo: ['/lessons/intro', '/lessons/next'] }],
	['too long a path', { returnTo: '/lessons/' + 'a'.repeat(600) }],
])('sells to someone signed out with %s, and asks Stripe exactly as before', async (_what, more) => {
	const f = guestBuyer()
	expect((await f.send(more)).status).toBe(200)
	expect(f.orders().map((order) => JSON.stringify(order))).toEqual([withoutLesson])
	expect(f.open.mock.calls[0]?.[1]).toEqual({ idempotencyKey: f.key })
	expect(f.pages).not.toHaveBeenCalled()
})

it('still refuses a field nobody knows', async () => {
	const f = guestBuyer()
	expect((await f.send({ returnToo: '/lessons/intro' })).status).toBe(400)
	expect(f.open).not.toHaveBeenCalled()
})

const one = '/lessons/intro~123'
const two = '/courses/react/intro'
const backTo = (lesson?: string) => (lesson ? '&returnTo=' + encodeURIComponent(lesson) : '')

it.each([one, two, '/playlists/react'])('takes someone signed out back to %s from both of Stripe’s ways out', async (lesson) => {
	const f = guestBuyer()
	expect((await f.send({ returnTo: lesson })).status).toBe(200)
	const { success_url, cancel_url, ...rest } = f.orders()[0]
	expect(cancel_url).toBe(now + backTo(lesson))
	expect(success_url).toBe(
		'https://egghead-web.vercel.app/signup/thanks?session_id={CHECKOUT_SESSION_ID}' + backTo(lesson)
	)
	// Nothing else about the order says so.
	expect({ ...JSON.parse(withoutLesson), success_url: 0, cancel_url: 0 }).toEqual({ ...rest, success_url: 0, cancel_url: 0 })
})

it.each([
	['another lesson', one, two],
	['no lesson any more', one, undefined],
	['a lesson now', undefined, one],
])('hands someone signed out the page they have when they come back with %s', async (_what, first, second) => {
	const f = guestBuyer()
	const reply = await (await f.send({ returnTo: first })).json()
	const again = await f.send({ returnTo: second })
	expect(again.status).toBe(200)
	expect((await again.json()).id).toBe(reply.id)
	// Asked with the new way back, then exactly as the first time. Never under another key.
	expect(f.orders().map((order) => order.cancel_url)).toEqual([first, second, first].map((lesson) => now + backTo(lesson)))
	expect(f.orders()[2]).toStrictEqual(f.orders()[0])
	expect(f.open.mock.calls.map(([, options]) => options)).toEqual(Array(3).fill({ idempotencyKey: f.key }))
	expect(f.pages.mock.calls).toEqual([[{ customer: guest.id, limit: 10 }]])
	expect(f.stripe.orders.size).toBe(1)
})

it('repeats the first order whole, with its discount and its end time, for someone back from another lesson', async () => {
	const f = everything(signedOut(), signup, '')
	const stripe = remembering(f.session)
	f.open.mockImplementation(stripe.open)
	f.pages.mockImplementation(async () => ({
		data: [...stripe.orders.values()].map((order) => ({ ...f.session, ...(order as object) })),
		has_more: false,
	}))
	for (const lesson of [one, two]) {
		const reply = await f.send({ returnTo: lesson })
		expect(reply.status).toBe(200)
		expect(await reply.json()).toMatchObject({ id: f.session.id, url: f.session.url })
	}
	const orders = f.open.mock.calls.map(([order]) => order)
	expect(orders.map((order) => order.cancel_url)).toEqual([one, two, one].map((lesson) => f.back + backTo(lesson)))
	expect(orders[0]).toMatchObject({ discounts: [{ coupon: 'synthetic' }], expires_at: f.expiresAt })
	expect(orders[2]).toStrictEqual(orders[0])
	expect(f.open.mock.calls.map(([, options]) => options)).toEqual(Array(3).fill({ idempotencyKey: f.key }))
	expect(stripe.orders.size).toBe(1)
})

it('goes by the attempt: a page from an earlier one, expired since, is not in the way', async () => {
	const f = signupFixture()
	const pages: Record<string, unknown>[] = []
	const orders = new Map<string, unknown>()
	// As at Stripe: one customer and one page per key, and each customer's own pages.
	const customers = new Map<string, object>()
	f.createCustomer.mockImplementation(async (_details: object, { idempotencyKey }: { idempotencyKey: string }) => {
		const made = customers.get(idempotencyKey) ?? { ...guest, balance: 0, id: `cus_guest${customers.size + 1}` }
		customers.set(idempotencyKey, made)
		return made
	})
	f.readCustomer.mockImplementation(async (customer: string) => ({ ...guest, balance: 0, id: customer }))
	f.open.mockImplementation(async (order: Record<string, unknown>, { idempotencyKey }: { idempotencyKey: string }) => {
		const known = orders.get(idempotencyKey)
		if (known && !isDeepStrictEqual(known, order)) throw stripeError('StripeIdempotencyError')
		orders.set(idempotencyKey, order)
		const own = pages.find((page) => page['customer'] === order['customer'])
		if (own) return { ...own, status: 'open' }
		const page = { ...f.signupSession, ...order, id: `cs_live_guest${pages.length + 1}` }
		pages.push(page)
		return page
	})
	f.pages.mockImplementation(async ({ customer }: { customer: string }) => ({
		data: pages.filter((page) => page['customer'] === customer),
		has_more: false,
	}))
	const send = async (attempt: number, returnTo: string) => {
		const reply = await f.send({ ...signup, attempt, returnTo }, signupLive)
		return [reply.status, z.object({ id: z.string() }).parse(await reply.json()).id]
	}
	expect(await send(2, one)).toEqual([200, 'cs_live_guest1'])
	Object.assign(pages[0] ?? {}, { status: 'expired', url: null })
	// The next attempt's answer is lost, and they come back from another lesson.
	expect(await send(3, two)).toEqual([200, 'cs_live_guest2'])
	expect(await send(3, one)).toEqual([200, 'cs_live_guest2'])
	expect(f.pages.mock.calls).toEqual([[{ customer: 'cus_guest2', limit: 10 }]])
	expect(pages.map((page) => page['cancel_url'])).toEqual([one, two].map((lesson) => now + backTo(lesson)))
})

const listed = { cancel_url: now + backTo(one) }
it.each([
	['no page is listed', [], false],
	['two pages are', [listed, listed], false],
	['there are more than it reads', [listed], true],
	['the page is another sign-up’s', [{ ...listed, client_reference_id: id }], false],
	['the page doesn’t carry the sign-up', [{ ...listed, metadata: {} }], false],
	['it is a test page', [{ ...listed, livemode: false }], false],
	['it has no way back', [{ cancel_url: null }], false],
	['its way back can’t be read', [{ cancel_url: 'pricing' }], false],
])('sends nothing more, and hands out no page, when %s', async (_why, pages, more) => {
	const f = guestBuyer()
	await f.send({ returnTo: one })
	f.pages.mockResolvedValue({ data: pages.map((page) => ({ ...f.signupSession, ...page })), has_more: more })
	expect((await f.send({ returnTo: two })).status).toBe(503)
	expect(f.open).toHaveBeenCalledTimes(2)
	expect(f.stripe.orders.size).toBe(1)
})

it('sends nothing more when the pages can’t be read, and looks for them after no other error', async () => {
	const f = guestBuyer()
	await f.send({ returnTo: one })
	f.pages.mockRejectedValueOnce(stripeError('StripeConnectionError'))
	expect((await f.send({ returnTo: two })).status).toBe(503)
	expect(f.open).toHaveBeenCalledTimes(2)
	f.pages.mockClear()
	const errors = [
		// Another error with Stripe's own words and status for a repeat that differs.
		Object.assign(new Error('Keys for idempotent requests can only be used with the same parameters'), { statusCode: 400 }),
		stripeError('StripeInvalidRequestError', { statusCode: 400 }),
		stripeError('StripeInvalidRequestError', { code: 'idempotency_key_in_use', statusCode: 409 }),
	]
	for (const error of errors) {
		f.open.mockRejectedValueOnce(error)
		expect((await f.send({ returnTo: two })).status).toBe(503)
	}
	expect(f.open).toHaveBeenCalledTimes(2 + errors.length)
	expect(f.pages).not.toHaveBeenCalled()
})

const choices = [
	{ selection: 'coupon:SAVE_20', country: 'US', kept: '&coupon=SAVE_20' },
	{ selection: 'ppp', country: 'SK', kept: '&ppp=1' },
]
const discountedBuyers = [
	['signed in', () => signedIn(), sale],
	['signed out', () => signedOut(), signup],
] as const
const discountedOrders = choices.flatMap((choice) =>
	discountedBuyers.map(([who, buyer, request]) => [choice.selection, who, () => discounted(buyer(), request, choice), choice.kept] as const)
)

it.each(discountedOrders)('keeps %s on the way back from Stripe, %s', async (_selection, _who, buyer, kept) => {
	const f = buyer()
	expect((await f.send({ returnTo: one })).status).toBe(200)
	expect(f.orders().map((order) => order.cancel_url)).toEqual([f.back + kept + backTo(one)])
	// Paying leads where it always did, and the rest of the order doesn't say so either.
	expect(f.orders()[0].success_url).not.toContain(kept)
	expect(f.orders()[0].discounts).toEqual([{ coupon: 'synthetic' }])
	expect((await f.send({ returnTo: one })).status).toBe(200)
	expect(f.orders()).toHaveLength(2)
	expect(f.stripe.orders.size).toBe(1)
})

it.each(discountedOrders)('opens a page with %s that the release before opened, %s', async (_selection, _who, buyer, kept) => {
	const f = buyer()
	expect((await f.send({ returnTo: one })).status).toBe(200)
	const [today] = f.orders()
	const old = { ...today, cancel_url: f.back + backTo(one) }
	f.stripe.orders.set(f.key, old)
	f.open.mockClear()
	expect((await f.send({ returnTo: one })).status).toBe(200)
	expect(today.cancel_url).toBe(f.back + kept + backTo(one))
	expect(f.orders()).toStrictEqual([today, old])
	expect(f.open.mock.calls.map(([, options]) => options)).toEqual(Array(2).fill({ idempotencyKey: f.key }))
	expect(f.stripe.orders).toEqual(new Map([[f.key, old]]))
})

it.each(choices)('hands someone signed out the page they have, with $selection, when they come back from another lesson', async (choice) => {
	const f = discounted(signedOut(), signup, choice)
	for (const lesson of [one, two]) expect((await f.send({ returnTo: lesson })).status).toBe(200)
	expect(f.orders().map((order) => order.cancel_url)).toEqual(
		[one, two, one].map((lesson) => f.back + choice.kept + backTo(lesson))
	)
	expect(f.orders()[2]).toStrictEqual(f.orders()[0])
	expect(f.stripe.orders.size).toBe(1)
})

// Our own codes are letters, digits, _ and -. An address is still written and read so
// that no other sign in one could end it early or add a part of its own.
it('writes and reads a coupon with any sign in it without a change', async () => {
	const odd = 'A&B +1%=é'
	const kept = '&coupon=A%26B%20%2B1%25%3D%C3%A9'
	expect(discountQuery('coupon:' + odd)).toBe(kept)
	expect(new URLSearchParams(discountQuery('coupon:' + odd)).get('coupon')).toBe(odd)
	const f = guestBuyer()
	const first = { ...JSON.parse(withoutLesson), cancel_url: now + kept }
	f.stripe.orders.set(f.key, first)
	expect((await f.send()).status).toBe(200)
	expect(f.orders().map((order) => order.cancel_url)).toEqual([now, now + kept])
	expect(f.stripe.orders).toEqual(new Map([[f.key, first]]))
})
