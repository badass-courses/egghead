import { discountKey, resolveDiscount, type DiscountRow } from '@egghead/discounts/catalog'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
	MEMBERSHIP_ORIGIN,
	PRO_BANDS,
	membershipCustomerMetadata,
	signupGuestCustomerMetadata,
} from '@egghead/core/membership-offer'
import { BUILDER_HOST, MEMBER_PATH, SETUP_PATH, openMembershipReply } from '@egghead/core/membership-request'
import { CHECKOUT_SESSION_SECONDS } from '@egghead/core/checkout-session'
import { handleMembershipRequest, type Environment } from '../../src/server/membership/requests'
import {
	BILLING_ALERTS,
	CLOSE_REQUEST,
	CLOSE_START_LIMIT_MS,
	CLOSE_TIMEOUT_MS,
	SETTLE_GAP_MS,
	SETTLE_LIMIT_MS,
	SETTLE_READ_TIMEOUT_MS,
	SETTLE_READS,
	supportReference,
} from '../../src/server/membership/session-billing'
import { decideAccess } from '../../src/server/access-policy'

import {
	key,
	operator,
	id,
	userId,
	customerId,
	organizationId,
	customer,
	sale,
	customerRequest,
	setupRequest,
	portal,
	expire,
	profile,
	project,
	live,
	setup,
	fixture,
	signed,
	intentId,
	guestEmail,
	signup,
	signupLive,
	guest,
	signupFixture,
	apex,
	apexLive,
	apexProfile,
	teamFixture,
} from './membership-fixtures'

// The wait between settle reads takes no time here; tests count it instead.
const pause = vi.hoisted(() => vi.fn<(ms: number) => Promise<void>>(async () => undefined))
vi.mock('node:timers/promises', async (original) => ({
	...(await original<typeof import('node:timers/promises')>()),
	setTimeout: pause,
}))
beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {})
	pause.mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.useRealTimers()
})

it('only the two exact machine paths reach their own handler without a staff session', () => {
	const guest = { signedIn: false, roles: [], hasBearer: false }
	for (const path of [MEMBER_PATH, SETUP_PATH]) {
		expect(decideAccess(path, guest)).toBe('allow')
		expect(decideAccess(path + '/extra', guest)).toBe('deny')
		expect(decideAccess(path, { ...guest, serverAction: true })).toBe('deny')
	}
	expect(decideAccess('/api/egghead', guest)).toBe('deny')
})

it('does not initialize Stripe outside the active production builder', async () => {
	const { send, provider } = fixture()
	for (const env of [
		{},
		project,
		{ ...live, VERCEL_ENV: 'preview' },
		{ ...live, VERCEL_PROJECT_ID: 'web' },
		{ ...live, STRIPE_SECRET_TOKEN: 'sk_test_synthetic' },
		{ ...live, SUBSCRIPTION_BUILDER_HMAC_KEY: 'bad' },
		{ ...live, SUBSCRIPTION_PORTAL_SETUP_KEY: operator },
		{ ...live, EGGHEAD_MEMBERSHIP_ADAPTER: undefined },
	])
		expect((await send(sale, env)).status).toBe(404)
	expect(provider).not.toHaveBeenCalled()
})
it('requires an intact signed POST path, body, timestamp and request id before loading Stripe', async () => {
	const { provider } = fixture()
	const good = signed(sale)
	const headers = good.headers
	const body = JSON.stringify(sale)
	const changed = new Headers(headers)
	changed.set('x-membership-id', 'c73c542d-9d25-43a4-90ea-999bfe24b682')
	for (const req of [
		signed(sale, MEMBER_PATH, operator),
		signed(sale, MEMBER_PATH, key, 33),
		signed(sale, MEMBER_PATH, key, -33),
		new Request(good.url, { method: 'POST', body }),
		new Request(good.url, { method: 'PUT', headers, body }),
		new Request(good.url, { method: 'POST', headers: changed, body }),
		new Request(good.url, {
			method: 'POST',
			headers,
			body: JSON.stringify({ ...sale, userId: 'other' }),
		}),
		new Request(good.url, { method: 'POST', headers, body: 'a'.repeat(5000) }),
		new Request(good.url + '?fixture=yes', { method: 'POST', headers, body }),
		new Request(good.url, { method: 'POST', headers: signed(sale, SETUP_PATH).headers, body }),
	]) {
		const result = await handleMembershipRequest(req, MEMBER_PATH, provider, live)
		expect(result.status).toBe(401)
		expect(await result.text()).toBe('')
	}
	expect(provider).not.toHaveBeenCalled()
})
it('refuses generic operations, injected Stripe parameters and erased identities', async () => {
	const { send, provider } = fixture()
	for (const input of [
		setupRequest,
		{ action: 'refund' },
		{ ...sale, quantity: 2 },
		{ ...sale, metadata: {} },
		{ ...sale, success_url: 'https://example.invalid' },
		{ ...sale, returnTo: 'https://example.invalid' },
		{ ...sale, returnTo: '/pricing' },
		{ ...sale, priceId: 'workshop' },
		{ ...sale, attempt: 'x' },
		{ ...sale, userId: 'erased' },
		{ ...customerRequest, email: 'erased@users.invalid' },
	])
		expect((await send(input)).status).toBe(400)
	expect(provider).not.toHaveBeenCalled()
})
it('repeated portal requests return no readable URL and use the original Stripe operation', async () => {
	const f = fixture()
	f.plans.mockResolvedValue({ has_more: false, data: [f.plan] })
	const request = signed(portal)
	const captures = await Promise.all(
		[request.clone(), request].map(async (copy) => {
			const result = await handleMembershipRequest(copy, MEMBER_PATH, f.provider, live)
			expect(result.status).toBe(200)
			expect(result.headers.get('cache-control')).toContain('no-store')
			const sealed = await result.json()
			expect(typeof sealed).toBe('string')
			expect(sealed).not.toContain('billing.stripe.com')
			expect(sealed).not.toContain(customerId)
			expect(openMembershipReply(sealed, key, request.headers)).toEqual({
				url: 'https://billing.stripe.com/p/session/synthetic',
			})
			expect(() => openMembershipReply(sealed, operator, request.headers)).toThrow()
			expect(() => openMembershipReply(sealed, key, signed(sale).headers)).toThrow()
			const other = new Headers(request.headers)
			other.set('x-membership-id', '8a0b4864-c40d-45df-a13f-0df520369e64')
			expect(() => openMembershipReply(sealed, key, other)).toThrow()
			expect(() => openMembershipReply(sealed.slice(1), key, request.headers)).toThrow()
			return sealed
		})
	)
	expect(captures[0]).not.toBe(captures[1])
	expect(f.openPortal.mock.calls[0]).toEqual(f.openPortal.mock.calls[1])
	expect(f.openPortal.mock.calls[0]?.[1]).toEqual({ idempotencyKey: 'egghead-pro-portal-' + id })
})
it('creates only the marked customer and retries with the identical idempotency key', async () => {
	const { send, createCustomer } = fixture()
	for (let i = 0; i < 2; i++)
		expect(await (await send(customerRequest)).json()).toEqual({ id: customerId })
	expect(createCustomer.mock.calls[0]).toEqual([
		{ email: customer.email, metadata: customer.metadata },
		{ idempotencyKey: expect.stringMatching(/^egghead-pro-customer-[a-f0-9]{64}$/) },
	])
	expect(createCustomer.mock.calls[1]).toEqual(createCustomer.mock.calls[0])
})
it.each(['annual', 'quarterly', 'monthly'] as const)(
	'builds only one server-priced %s seat and the same session on a retry',
	async (interval) => {
		const { order, session, send, open } = fixture(interval)
		for (let i = 0; i < 2; i++) {
			const result = await send({
				...sale,
				priceId: 'egghead-pro-' + interval,
				stripePriceId: 'price_' + interval,
			})
			expect(result.status).toBe(200)
			expect(await result.json()).toEqual({
				id: session.id,
				url: session.url,
				expires_at: session.expires_at,
				livemode: true,
			})
		}
		expect(open.mock.calls[0]).toEqual([
			order,
			{ idempotencyKey: 'egghead-subscription-checkout:' + id },
		])
		expect(open.mock.calls[1]).toEqual(open.mock.calls[0])
		expect(order.line_items).toEqual([{ price: 'price_' + interval, quantity: 1 }])
		expect(order.metadata).toEqual(order.subscription_data.metadata)
		expect(order.success_url.startsWith(MEMBERSHIP_ORIGIN + '/thanks/subscription?')).toBe(true)
	}
)
it.each(['annual', 'quarterly', 'monthly'] as const)(
	'checks each %s volume tier, flat fees and decimals',
	async (interval) => {
		const f = fixture(interval)
		for (const index of PRO_BANDS.keys()) {
			for (const change of [
				{ up_to: 0 },
				{ unit_amount: 1 },
				{ unit_amount_decimal: '0.001' },
				{ flat_amount: 1 },
				{ flat_amount_decimal: '1' },
			]) {
				const tiers = f.price.tiers.map((tier, n) => (n === index ? { ...tier, ...change } : tier))
				f.readPrice.mockResolvedValueOnce({ ...f.price, tiers })
				expect(
					(
						await f.send({
							...sale,
							priceId: 'egghead-pro-' + interval,
							stripePriceId: 'price_' + interval,
						})
					).status
				).toBe(503)
			}
		}
		expect(f.open).not.toHaveBeenCalled()
	}
)
it('rejects mismatched prices, owners, live modes and existing subscriptions before starting checkout', async () => {
	const f = fixture()
	const refused = async (input = sale) => expect((await f.send(input)).status).toBe(503)
	await refused({ ...sale, stripePriceId: 'price_other' })
	for (const patch of [
		{ active: false },
		{ livemode: false },
		{ product: 'prod_other' },
		{ tiers: [{ up_to: 4, unit_amount: 1 }] },
		{ recurring: { ...f.price.recurring, interval: 'month' } },
	]) {
		f.readPrice.mockResolvedValueOnce({ ...f.price, ...patch })
		await refused()
	}
	for (const patch of [
		{ livemode: false },
		{ id: 'cus_other' },
		{ deleted: true },
		{ metadata: { ...customer.metadata, userId: 'other' } },
	]) {
		f.readCustomer.mockResolvedValueOnce({ ...customer, ...patch })
		await refused()
	}
	f.plans.mockResolvedValueOnce({ has_more: false, data: [f.plan] })
	await refused()
	f.plans.mockResolvedValueOnce({ has_more: true, data: [] })
	await refused()
	f.plans.mockResolvedValueOnce({ has_more: false, data: [{ ...f.plan, status: 'canceled' }] })
	await refused()
	expect(f.open).not.toHaveBeenCalled()
})
it('expires only the same open unpaid session, after a fresh check', async () => {
	const f = fixture()
	for (const patch of [
		{ status: 'complete' },
		{ status: 'expired' },
		{ customer: 'cus_other' },
		{ mode: 'payment' },
		{ payment_intent: 'pi_processing' },
		{ payment_status: 'paid' },
		{ subscription: 'sub_created' },
		{ metadata: { ...f.session.metadata, organizationId: 'another' } },
		{ metadata: { ...f.session.metadata, egghead_checkout_id: 'another' } },
		{ line_items: { ...f.session.line_items, data: [{ quantity: 2, price: f.price }] } },
	]) {
		f.lookup.mockResolvedValueOnce({ ...f.session, ...patch })
		expect((await f.send(expire)).status).toBe('status' in patch ? 200 : 503)
	}
	expect(f.close).not.toHaveBeenCalled()
	expect(await (await f.send(expire)).json()).toEqual({ status: 'expired' })
	expect(f.close).toHaveBeenCalledOnce()
})
/** A signed-in buyer's own individual session, with a card declined on it. */
function declinedIndividual() {
	const f = fixture()
	const state = {
		session: 'open',
		subscription: 'incomplete',
		invoices: ['open'],
		/** Runs as the expire reaches Stripe. */
		onExpire: () => {
			state.session = 'expired'
			state.subscription = 'incomplete_expired'
			state.invoices = ['void']
		},
	}
	const session = () => ({
		...f.session,
		status: state.session,
		payment_status: state.session === 'complete' ? 'paid' : 'unpaid',
		payment_intent: null,
		subscription: 'sub_declined',
	})
	f.lookup.mockImplementation(async () => session())
	f.readPlan.mockImplementation(async () => ({
		id: 'sub_declined', livemode: true, customer: customerId, status: state.subscription,
	}))
	f.invoices.mockImplementation(async () => ({
		has_more: false,
		data: state.invoices.map((status) => ({ livemode: true, subscription: 'sub_declined', status })),
	}))
	f.close.mockImplementation(async () => {
		state.onExpire()
		if (state.session !== 'expired') throw new Error('This Checkout Session is no longer open')
		return session()
	})
	const send = async () => {
		const reply = await f.send(expire)
		return reply.ok ? reply.json() : reply.status
	}
	return { ...f, state, session, send }
}
it('individual expire: a declined session is closed, then read back, and a second close checks it again', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	expect(await f.send()).toEqual({ status: 'expired' })
	// No idempotency key: Stripe would replay a stored failure for it. 5 s and
	// no retry (CLOSE_REQUEST).
	expect(f.close.mock.calls).toEqual([['cs_live_synthetic', {}, CLOSE_REQUEST]])
	// Before the close and again after it, always from Stripe.
	expect(f.readPlan.mock.calls).toEqual([['sub_declined'], ['sub_declined']])
	// The reply was lost: a second close finds it closed, and checks it again.
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.close).toHaveBeenCalledTimes(1)
	expect(f.readPlan).toHaveBeenCalledTimes(3)
	expect(log).not.toHaveBeenCalled()
})
it('individual expire: an already-expired session whose plan has not ended is refused at once, with one alert', async () => {
	const f = declinedIndividual()
	Object.assign(f.state, { session: 'expired' })
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	expect(await f.send()).toBe(503)
	expect(f.close).not.toHaveBeenCalled()
	expect(pause).not.toHaveBeenCalled()
	const detail = { stripeSubscriptionId: 'sub_declined', subscription: 'incomplete', invoices: ['open'] }
	expect(log.mock.calls).toEqual([[`${BILLING_ALERTS.individual.payable} ${JSON.stringify(detail)}`]])
	// Once Stripe has ended it, the same request reports it expired.
	Object.assign(f.state, { subscription: 'incomplete_expired', invoices: ['void'] })
	expect(await f.send()).toEqual({ status: 'expired' })
})
it('individual expire: a failed first read after the close raises one alert, with only the session\'s reference', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	const onExpire = f.state.onExpire
	f.state.onExpire = () => {
		onExpire()
		f.invoices.mockRejectedValueOnce(new Error('Stripe is unavailable'))
	}
	expect(await f.send()).toBe(503)
	expect(f.close).toHaveBeenCalledTimes(1)
	expect(log.mock.calls).toEqual([
		[`${BILLING_ALERTS.individual.unchecked} reference=${supportReference('cs_live_synthetic')}`],
	])
	const logged = JSON.stringify(log.mock.calls)
	for (const value of ['cs_live_synthetic', customerId, userId, organizationId, 'sub_declined'])
		expect(logged).not.toContain(value)
})
it('individual expire: a payment between the read and the close reports complete', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	// Stripe refuses the close: the buyer has just paid.
	f.state.onExpire = () => Object.assign(f.state, { session: 'complete', subscription: 'active', invoices: ['paid'] })
	expect(await f.send()).toEqual({ status: 'complete' })
	expect(f.close).toHaveBeenCalledTimes(1)
	// Read before the close, and again once Stripe refused it.
	expect(f.lookup).toHaveBeenCalledTimes(2)
	expect(log).not.toHaveBeenCalled()
})
it('individual expire: a session that moved on before the close is read again and never closed', async () => {
	for (const [moved, reply] of [
		[{ session: 'complete', subscription: 'active', invoices: ['paid'] }, { status: 'complete' }],
		[{ session: 'expired', subscription: 'incomplete_expired', invoices: ['void'] }, { status: 'expired' }],
		[{ session: 'open', subscription: 'active', invoices: ['paid'] }, 503],
	] as const) {
		const f = declinedIndividual()
		vi.spyOn(console, 'error').mockImplementation(() => {})
		// The billing read sees it paid or closed by another click; the session
		// read after it gives this.
		f.invoices.mockImplementationOnce(async () => {
			Object.assign(f.state, moved)
			return { has_more: false, data: [{ livemode: true, subscription: 'sub_declined', status: 'paid' }] }
		})
		expect(await f.send()).toEqual(reply)
		expect(f.close).not.toHaveBeenCalled()
		vi.restoreAllMocks()
	}
})
it('individual expire: a first read after the close that never answers is given up after its limit, with the unchecked alert', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		const f = declinedIndividual()
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		const onExpire = f.state.onExpire
		f.state.onExpire = () => {
			onExpire()
			f.readPlan.mockReturnValueOnce(new Promise(() => {}))
		}
		const reply = f.send()
		await vi.advanceTimersByTimeAsync(SETTLE_READ_TIMEOUT_MS)
		expect(await reply).toBe(503)
		expect(pause).not.toHaveBeenCalled()
		expect(log.mock.calls).toEqual([
			[`${BILLING_ALERTS.individual.unchecked} reference=${supportReference('cs_live_synthetic')}`],
		])
	} finally {
		vi.useRealTimers()
	}
})
it('individual expire: a close that lands but times out is read again and settled, with no alert', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.close.mockImplementationOnce(async () => {
		f.state.onExpire()
		throw Object.assign(new Error('Request aborted due to timeout being reached'), {
			type: 'StripeConnectionError',
		})
	})
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.close).toHaveBeenCalledTimes(1)
	expect(log).not.toHaveBeenCalled()
})
/** Let pending answers reach the test without moving the clock. Never waits on
 * the request itself, so one that isn't given up fails an assertion, not the
 * test's time limit. */
const flushed = (left = 50): Promise<void> =>
	left === 0 ? Promise.resolve() : new Promise<void>((resolve) => setImmediate(resolve)).then(() => flushed(left - 1))
const connectionLost = () =>
	Object.assign(new Error('Request aborted due to timeout being reached'), { type: 'StripeConnectionError' })
it('individual expire: a close whose connection failed, read still open, fails the click with the unchecked alert', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.close.mockRejectedValueOnce(connectionLost())
	expect(await f.send()).toBe(503)
	expect(f.state.session).toBe('open')
	// Stripe may still finish that close, and nothing else in the click looks again.
	expect(log.mock.calls).toEqual([
		[
			`${BILLING_ALERTS.individual.unchecked} reference=${supportReference('cs_live_synthetic')} closeType=StripeConnectionError closeCode=none`,
		],
	])
	// The next click closes it.
	expect(await f.send()).toEqual({ status: 'expired' })
})
it('individual expire: a 500 on the close, read still open, fails the click with the unchecked alert', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.close.mockRejectedValueOnce(Object.assign(new Error('Stripe is unavailable'), { type: 'StripeAPIError' }))
	expect(await f.send()).toBe(503)
	// A 500 doesn't say whether the close took effect.
	expect(log.mock.calls).toEqual([
		[
			`${BILLING_ALERTS.individual.unchecked} reference=${supportReference('cs_live_synthetic')} closeType=StripeAPIError closeCode=none`,
		],
	])
})
it('individual expire: a close Stripe refused, read still open, raises no alert', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.close.mockRejectedValueOnce(
		Object.assign(new Error('Stripe refused the request'), { type: 'StripeInvalidRequestError' })
	)
	expect(await f.send()).toBe(503)
	expect(log).not.toHaveBeenCalled()
})
it('individual expire: a close that never answers is given up at 5 s, read again, and alerted while still open', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		const f = declinedIndividual()
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.close.mockReturnValueOnce(new Promise(() => {}))
		let outcome: unknown = 'waiting'
		void f.send().then((result) => (outcome = result))
		await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS - 1)
		expect(outcome).toBe('waiting')
		await vi.advanceTimersByTimeAsync(1)
		await flushed()
		expect(outcome).toBe(503)
		expect(log.mock.calls).toEqual([
			[
				`${BILLING_ALERTS.individual.unchecked} reference=${supportReference('cs_live_synthetic')} closeType=CloseLimit closeCode=none`,
			],
		])
	} finally {
		vi.useRealTimers()
	}
})
it('individual expire: a close that never answers but that Stripe finished is read as expired and settled', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		const f = declinedIndividual()
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.close.mockImplementationOnce(() => {
			f.state.onExpire()
			return new Promise(() => {})
		})
		let outcome: unknown = 'waiting'
		void f.send().then((result) => (outcome = result))
		await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS)
		await flushed()
		expect(outcome).toEqual({ status: 'expired' })
		expect(log).not.toHaveBeenCalled()
	} finally {
		vi.useRealTimers()
	}
})
it('individual expire: no close starts once the reads before it took more than 9 s', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	let clock = 0
	vi.spyOn(performance, 'now').mockImplementation(() => clock)
	f.lookup.mockImplementationOnce(async () => {
		clock += CLOSE_START_LIMIT_MS + 1
		return f.session()
	})
	expect(await f.send()).toBe(503)
	expect(f.close).not.toHaveBeenCalled()
	expect(f.state.session).toBe('open')
	expect(log).not.toHaveBeenCalled()
	// Just inside the limit, the next click closes it.
	clock = 0
	f.lookup.mockImplementationOnce(async () => {
		clock += CLOSE_START_LIMIT_MS
		return f.session()
	})
	expect(await f.send()).toEqual({ status: 'expired' })
})
it('individual expire: a close that fails, then a read that fails, raises the unchecked alert', async () => {
	const f = declinedIndividual()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	// The close may have landed: Stripe's answer and the read after it are lost.
	f.close.mockImplementationOnce(async () => {
		f.lookup.mockRejectedValueOnce(new Error('Stripe is unavailable'))
		throw Object.assign(new Error('Could not expire cs_live_synthetic for ' + customerId), {
			type: 'StripeAPIError',
			code: 'processing_error',
		})
	})
	expect(await f.send()).toBe(503)
	// Only Stripe's fixed fields, never the message, which names the session.
	expect(log.mock.calls).toEqual([
		[
			`${BILLING_ALERTS.individual.unchecked} reference=${supportReference('cs_live_synthetic')} closeType=StripeAPIError closeCode=processing_error`,
		],
	])
	const logged = JSON.stringify(log.mock.calls)
	for (const value of ['cs_live_synthetic', customerId, userId, organizationId]) expect(logged).not.toContain(value)
})
it('individual expire: a read after a failed close that never answers is given up at 3 s, with the unchecked alert', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		const f = declinedIndividual()
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.close.mockImplementationOnce(async () => {
			f.lookup.mockReturnValueOnce(new Promise(() => {}))
			throw new Error('Stripe is unavailable')
		})
		const reply = f.send()
		await vi.advanceTimersByTimeAsync(SETTLE_READ_TIMEOUT_MS)
		expect(await reply).toBe(503)
		expect(log.mock.calls).toEqual([
			[
				`${BILLING_ALERTS.individual.unchecked} reference=${supportReference('cs_live_synthetic')} closeType=none closeCode=none`,
			],
		])
	} finally {
		vi.useRealTimers()
	}
})
it('individual expire: a failed read of a session nobody just closed raises no unchecked alert', async () => {
	const f = declinedIndividual()
	Object.assign(f.state, { session: 'expired' })
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.invoices.mockRejectedValueOnce(new Error('Stripe is unavailable'))
	expect(await f.send()).toBe(503)
	expect(log).not.toHaveBeenCalled()
})
it('individual expire: every settle read clears its time limit once Stripe answers', async () => {
	const f = declinedIndividual()
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		// Stripe leaves the plan incomplete at the close and ends it during the wait.
		f.state.onExpire = () => Object.assign(f.state, { session: 'expired', subscription: 'incomplete', invoices: ['open'] })
		pause.mockImplementationOnce(async () => {
			Object.assign(f.state, { subscription: 'incomplete_expired', invoices: ['void'] })
		})
		expect(await f.send()).toEqual({ status: 'expired' })
		expect(pause).toHaveBeenCalledTimes(1)
		expect(vi.getTimerCount()).toBe(0)
	} finally {
		vi.useRealTimers()
	}
})
it('individual checkout: a session closes at the expiry web reserved, and any other is refused', async () => {
	const f = fixture()
	const now = Math.floor(Date.now() / 1000)
	vi.spyOn(Date, 'now').mockReturnValue(now * 1000)
	const expiresAt = now + 1860
	f.open.mockResolvedValue({ ...f.session, expires_at: expiresAt })
	for (let i = 0; i < 2; i++) expect((await f.send({ ...sale, expiresAt })).status).toBe(200)
	expect(f.open.mock.calls[0]).toEqual([
		{ ...f.order, expires_at: expiresAt },
		{ idempotencyKey: 'egghead-subscription-checkout:' + id },
	])
	expect(f.open.mock.calls[1]).toEqual(f.open.mock.calls[0])
	f.provider.mockClear()
	for (const bad of [0, -1, expiresAt + 0.5, String(expiresAt), null, now - 60, now])
		expect((await f.send({ ...sale, expiresAt: bad })).status).toBe(400)
	expect(f.provider).not.toHaveBeenCalled()
	// A session that would close at any other time is never handed out.
	f.open.mockResolvedValue({ ...f.session, expires_at: now + 86_400 })
	expect((await f.send({ ...sale, expiresAt })).status).toBe(503)
	// Without one, the request and Stripe's parameters are as before.
	f.open.mockResolvedValue(f.session)
	expect((await f.send(sale)).status).toBe(200)
	expect(f.open.mock.lastCall?.[0]).toEqual(f.order)
})
it("keeps billing available while sales are paused and limits it to the member's own plan", async () => {
	const f = fixture()
	const paused = { ...live, EGGHEAD_MEMBERSHIP_SALES: undefined }
	for (const input of [sale, customerRequest, expire])
		expect((await f.send(input, paused)).status).toBe(503)
	expect(f.provider).not.toHaveBeenCalled()
	f.plans.mockResolvedValue({ has_more: false, data: [f.plan] })
	expect((await f.send(portal, paused)).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledWith(
		{ configuration: profile.id, customer: customerId, return_url: 'https://egghead-web.vercel.app/profile' },
		{ idempotencyKey: 'egghead-pro-portal-' + id }
	)
	for (const patch of [
		{ is_default: true },
		{ active: false },
		{ metadata: {} },
		{ features: { ...profile.features, subscription_update: { enabled: true } } },
	]) {
		f.getProfile.mockResolvedValueOnce({ ...profile, ...patch })
		expect((await f.send(portal)).status).toBe(503)
	}
	expect((await f.send({ ...portal, subscriptionId: 'sub_other' })).status).toBe(503)
	f.plans.mockResolvedValueOnce({ has_more: false, data: [f.plan, { ...f.plan, id: 'sub_other' }] })
	expect((await f.send(portal)).status).toBe(503)
	expect(f.openPortal).toHaveBeenCalledOnce()
})
it('requires a separate operator, refuses ambiguous profiles and creates at most one new non-default profile', async () => {
	const f = fixture()
	expect(
		(
			await handleMembershipRequest(
				signed(setupRequest, SETUP_PATH, key),
				SETUP_PATH,
				f.provider,
				setup
			)
		).status
	).toBe(401)
	for (const override of [
		live,
		{ ...setup, EGGHEAD_MEMBERSHIP_ADAPTER: '1' },
		{ ...setup, SUBSCRIPTION_PORTAL_SETUP_KEY: undefined },
		{ ...setup, SUBSCRIPTION_BUILDER_HMAC_KEY: operator },
		{ ...setup, EGGHEAD_MEMBERSHIP_SALES: '1' },
	])
		expect((await f.provision(override)).status).toBe(404)
	expect(f.provider).not.toHaveBeenCalled()
	for (const response of [
		{ data: [], has_more: false },
		{ data: [f.existing], has_more: true },
		{ data: [f.existing, profile, profile], has_more: false },
	]) {
		f.listProfiles.mockResolvedValueOnce(response)
		expect((await f.provision()).status).toBe(503)
	}
	expect(f.createProfile).not.toHaveBeenCalled()
	expect(await (await f.provision()).json()).toEqual({ id: profile.id })
	f.listProfiles.mockResolvedValueOnce({ data: [f.existing, profile], has_more: false })
	expect(await (await f.provision()).json()).toEqual({ id: profile.id })
	expect(f.createProfile).toHaveBeenCalledOnce()
	expect(f.createProfile.mock.calls[0]?.[0]).not.toHaveProperty('is_default')
	expect(f.createProfile.mock.calls[0]?.[0]).toMatchObject({
		features: { subscription_cancel: { mode: 'at_period_end', proration_behavior: 'none' } },
	})
})
it('keeps request and provider details out of failures', async () => {
	const f = fixture()
	f.createCustomer.mockRejectedValueOnce(new Error(customer.email))
	const response = await f.send(customerRequest)
	expect(response.status).toBe(503)
	expect(await response.text()).toBe('')
	expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(customer.email)
})

it.each([1, 0, -500])('checks the current guest balance (%i) even when create replays zero', async (balance) => {
	const f = signupFixture()
	f.readCustomer.mockResolvedValue({ ...guest, balance })
	const response = await f.send(signup, signupLive)
	expect(f.readCustomer).toHaveBeenCalledWith(guest.id)
	expect(response.status).toBe(200)
	if (balance > 0) {
		expect(await response.json()).toEqual({ kind: 'refused', reason: 'debit-balance' })
		expect(f.open).not.toHaveBeenCalled()
	} else {
		expect(await response.json()).toMatchObject({ id: f.signupSession.id })
		expect(f.open).toHaveBeenCalledOnce()
	}
})

it('native signup checkout stays closed until its own switch is on', async () => {
	const f = signupFixture()
	expect((await f.send(signup)).status).toBe(503)
	expect((await f.send(signup, { ...live, EGGHEAD_NATIVE_SIGNUP_ENABLED: 'true' })).status).toBe(503)
	expect(
		(await f.send(signup, { ...signupLive, EGGHEAD_MEMBERSHIP_SALES: undefined })).status
	).toBe(503)
	expect(f.open).not.toHaveBeenCalled()
})
it('native signup checkout refuses unsigned, tampered, user-bearing, erased and intent-less requests', async () => {
	const f = signupFixture()
	const unsigned = new Request(BUILDER_HOST + MEMBER_PATH, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(signup),
	})
	expect((await handleMembershipRequest(unsigned, MEMBER_PATH, f.provider, signupLive)).status).toBe(
		401
	)
	const genuine = signed(signup)
	const tampered = new Request(genuine.url, {
		method: 'POST',
		headers: genuine.headers,
		body: JSON.stringify({ ...signup, email: 'other@example.invalid' }),
	})
	expect((await handleMembershipRequest(tampered, MEMBER_PATH, f.provider, signupLive)).status).toBe(
		401
	)
	const { signupIntentId: _dropped, ...intentless } = signup
	for (const input of [
		intentless,
		{ ...signup, userId },
		{ ...signup, quantity: 2 },
		{ ...signup, priorSessionId: 'cs_live_x' },
		{ ...signup, signupIntentId: 'x' },
		{ ...signup, attempt: 0 },
		{ ...signup, email: 'erased@users.invalid' },
		{ ...signup, priceId: 'workshop' },
	])
		expect((await f.send(input, signupLive)).status).toBe(400)
	expect(f.provider).not.toHaveBeenCalled()
})
it('native signup checkout refuses an off-catalogue or changed price before any customer', async () => {
	const f = signupFixture()
	expect((await f.send({ ...signup, stripePriceId: 'price_other' }, signupLive)).status).toBe(503)
	for (const patch of [{ active: false }, { livemode: false }, { product: 'prod_other' }]) {
		f.readPrice.mockResolvedValueOnce({ ...f.price, ...patch })
		expect((await f.send(signup, signupLive)).status).toBe(503)
	}
	expect(f.createCustomer).not.toHaveBeenCalled()
	expect(f.open).not.toHaveBeenCalled()
})
it('native signup checkout refuses a session Stripe returns for another intent, customer, amount or host', async () => {
	const f = signupFixture()
	const other = '22222222-3333-4444-8555-666666666666'
	for (const patch of [
		{ client_reference_id: other },
		{ client_reference_id: null },
		{ metadata: { ...f.params.metadata, signup_intent_id: other } },
		{ customer: 'cus_other' },
		{ amount_total: 1 },
		{ livemode: false },
		{ status: 'complete' },
		{ url: 'https://evil.example.test/pay' },
	]) {
		f.open.mockResolvedValueOnce({ ...f.signupSession, ...patch })
		expect((await f.send(signup, signupLive)).status).toBe(503)
	}
	expect(f.open).toHaveBeenCalledTimes(8)
})
it('native signup expire (Sol r2 pay): only an open unpaid signup session of this intent, behind both switches', async () => {
	const f = signupFixture()
	const request = { action: 'signup-expire', signupIntentId: intentId, sessionId: 'cs_live_guest' }
	const session = { ...f.signupSession, payment_status: 'unpaid', payment_intent: null, subscription: null }
	expect((await f.send(request)).status).toBe(503)
	expect((await f.send(request, { ...signupLive, EGGHEAD_MEMBERSHIP_SALES: undefined })).status).toBe(
		503
	)
	expect(f.lookup).not.toHaveBeenCalled()
	for (const input of [
		{ ...request, sessionId: 'cs_test_guest' },
		{ ...request, signupIntentId: 'x' },
		{ ...request, userId },
	])
		expect((await f.send(input, signupLive)).status).toBe(400)
	const other = '22222222-3333-4444-8555-666666666666'
	for (const patch of [
		{ status: 'complete' },
		{ status: 'expired' },
		{ client_reference_id: other },
		{ client_reference_id: userId },
		{ livemode: false },
		{ mode: 'payment' },
		{ metadata: { ...f.params.metadata, signup: 'rails' } },
		{ payment_status: 'paid' },
		{ payment_intent: 'pi_processing' },
	]) {
		f.lookup.mockResolvedValueOnce({ ...session, ...patch })
		expect((await f.send(request, signupLive)).status).toBe('status' in patch ? 200 : 503)
	}
	expect(f.close).not.toHaveBeenCalled()
	// No card was tried, so there is nothing more to read.
	expect(f.readPlan).not.toHaveBeenCalled()
	expect(f.invoices).not.toHaveBeenCalled()
	// Another intent's metadata on this intent's session (p3) is still closed.
	f.lookup.mockResolvedValueOnce({
		...session,
		metadata: { ...f.params.metadata, signup_intent_id: other },
	})
	f.close.mockResolvedValueOnce({ ...session, status: 'expired' })
	expect(await (await f.send(request, signupLive)).json()).toEqual({ status: 'expired' })
	expect(f.close.mock.calls).toEqual([['cs_live_guest', {}, CLOSE_REQUEST]])
})
it('native signup expire (Sol r4 pay p2): a payment that lands before the expire reports complete, not an error', async () => {
	const f = signupFixture()
	const request = { action: 'signup-expire', signupIntentId: intentId, sessionId: 'cs_live_guest' }
	const open = { ...f.signupSession, payment_status: 'unpaid', payment_intent: null, subscription: null }
	// Open and unpaid when read; paid by the time Stripe takes the expire.
	f.lookup.mockResolvedValueOnce(open)
	f.close.mockRejectedValueOnce(new Error('This Checkout Session is no longer open'))
	f.lookup.mockResolvedValueOnce({ ...open, status: 'complete', payment_status: 'paid' })
	const paid = await f.send(request, signupLive)
	expect(paid.status).toBe(200)
	expect(await paid.json()).toEqual({ status: 'complete' })
	// Still open after a failed expire: the error stands.
	f.lookup.mockResolvedValueOnce(open)
	f.close.mockRejectedValueOnce(new Error('Stripe is unavailable'))
	f.lookup.mockResolvedValueOnce(open)
	expect((await f.send(request, signupLive)).status).toBe(503)
	expect(f.lookup).toHaveBeenCalledTimes(4)
})
/** The SDK the payment adapter pins. This app has no `stripe` of its own. */
const adapter = createRequire(import.meta.url).resolve('@coursebuilder/commerce/stripe-provider')
const sdk: { errors: { StripePermissionError: new (raw: { message: string }) => Error } } =
	createRequire(adapter)('stripe')

/** Stripe after a declined card, or with a bank prompt still waiting: the open
 * session has an `incomplete` subscription with an `open` invoice. An expire
 * ends the one and voids the other.
 */
function declinedSession() {
	const f = signupFixture()
	const state = {
		session: 'open',
		subscription: 'incomplete',
		invoices: ['open'],
		/** Runs as the expire reaches Stripe. */
		onExpire: () => {
			state.session = 'expired'
			state.subscription = 'incomplete_expired'
			state.invoices = ['void']
		},
	}
	const session = () => ({
		...f.signupSession,
		status: state.session,
		payment_status: state.session === 'complete' ? 'paid' : 'unpaid',
		payment_intent: null,
		subscription: 'sub_declined',
	})
	f.lookup.mockImplementation(async () => session())
	f.readPlan.mockImplementation(async () => ({
		id: 'sub_declined', livemode: true, customer: guest.id, status: state.subscription,
	}))
	f.invoices.mockImplementation(async () => ({
		has_more: false,
		data: state.invoices.map((status) => ({ livemode: true, subscription: 'sub_declined', status })),
	}))
	f.close.mockImplementation(async () => {
		state.onExpire()
		if (state.session !== 'expired') throw new Error('This Checkout Session is no longer open')
		return session()
	})
	const send = async () => {
		const reply = await f.send(
			{ action: 'signup-expire', signupIntentId: intentId, sessionId: 'cs_live_guest' },
			signupLive
		)
		return reply.ok ? reply.json() : reply.status
	}
	return { ...f, state, session, send }
}

it('native signup expire: a close whose connection failed, read still open, fails the click with the unchecked alert', async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.close.mockRejectedValueOnce(connectionLost())
	expect(await f.send()).toBe(503)
	expect(log.mock.calls).toEqual([
		[
			`${BILLING_ALERTS.signup.unchecked} reference=${supportReference('cs_live_guest')} closeType=StripeConnectionError closeCode=none`,
		],
	])
})
it('native signup expire: no close starts once the reads before it took more than 9 s', async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	let clock = 0
	vi.spyOn(performance, 'now').mockImplementation(() => clock)
	f.lookup.mockImplementationOnce(async () => {
		clock += CLOSE_START_LIMIT_MS + 1
		return f.session()
	})
	expect(await f.send()).toBe(503)
	expect(f.close).not.toHaveBeenCalled()
	expect(log).not.toHaveBeenCalled()
})
it('native signup expire: a close that fails, then a read that fails, raises the unchecked alert', async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.state.onExpire = () => {
		f.lookup.mockRejectedValueOnce(new Error('Stripe is unavailable'))
	}
	expect(await f.send()).toBe(503)
	expect(log.mock.calls).toEqual([
		[`${BILLING_ALERTS.signup.unchecked} reference=${supportReference('cs_live_guest')} closeType=none closeCode=none`],
	])
})
it('native signup expire: a session is closed after a declined card or with a bank prompt waiting, then read back', async () => {
	const f = declinedSession()
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.close.mock.calls).toEqual([['cs_live_guest', {}, CLOSE_REQUEST]])
	// Before the close and again after it, always from Stripe.
	expect(f.readPlan.mock.calls).toEqual([['sub_declined'], ['sub_declined']])
	const all = { subscription: 'sub_declined', limit: 100 }
	expect(f.invoices.mock.calls).toEqual([[all], [all]])
	const order = [f.readPlan, f.invoices, f.close].flatMap((call) => call.mock.invocationCallOrder)
	expect(order[4]).toBeGreaterThan(Math.max(order[0] ?? 0, order[2] ?? 0))
	expect(order[4]).toBeLessThan(Math.min(order[1] ?? 0, order[3] ?? 0))
	// The reply was lost: a second close finds it closed, and checks it again.
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.close).toHaveBeenCalledTimes(1)
	expect(f.readPlan).toHaveBeenCalledTimes(3)
	expect(f.invoices).toHaveBeenCalledTimes(3)
})
it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused', 'canceled', 'incomplete_expired'])(
	'native signup expire: an open session whose subscription is %s is never closed',
	async (status) => {
		const f = declinedSession()
		f.state.subscription = status
		expect(await f.send()).toBe(503)
		// Not even with nothing left to pay: the session itself is still open.
		f.state.invoices = ['void']
		expect(await f.send()).toBe(503)
		expect(f.close).not.toHaveBeenCalled()
	}
)
it('native signup expire: if the subscription or its invoices cannot be read or are not this session\'s, nothing is closed', async () => {
	const f = declinedSession()
	const plan = { id: 'sub_declined', livemode: true, customer: guest.id, status: 'incomplete' }
	const invoice = { livemode: true, subscription: 'sub_declined', status: 'open' }
	for (const patch of [{ id: 'sub_other' }, { livemode: false }, { customer: 'cus_other' }]) {
		f.readPlan.mockResolvedValueOnce({ ...plan, ...patch })
		expect(await f.send()).toBe(503)
	}
	for (const page of [
		{ has_more: true, data: [invoice] },
		{ has_more: false, data: [] },
		{ has_more: false, data: [{ ...invoice, livemode: false }] },
		{ has_more: false, data: [invoice, { ...invoice, subscription: 'sub_other' }] },
	]) {
		f.invoices.mockResolvedValueOnce(page)
		expect(await f.send()).toBe(503)
	}
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	// Stripe down is an ordinary refusal, with no alert.
	for (const type of ['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError']) {
		f.invoices.mockRejectedValueOnce(Object.assign(new Error('Stripe is unavailable'), { type }))
		expect(await f.send()).toBe(503)
	}
	expect(log).not.toHaveBeenCalled()
	// A key without permission to read invoices has its own line, without Stripe's text.
	f.invoices.mockRejectedValueOnce(
		new sdk.errors.StripePermissionError({ message: 'key rk_live_x lacks rak_invoice_read' })
	)
	expect(await f.send()).toBe(503)
	expect(log.mock.calls).toEqual([[BILLING_ALERTS.signup.forbidden]])
	f.readPlan.mockRejectedValueOnce(new Error('Stripe is unavailable'))
	expect(await f.send()).toBe(503)
	expect(f.close).not.toHaveBeenCalled()
})
// `waits`: a state still on its way to settled is read again before refusing.
it.each([
	['the subscription is still incomplete', 'incomplete', ['void'], SETTLE_READS - 1],
	['the subscription and invoice are untouched', 'incomplete', ['open'], SETTLE_READS - 1],
	['the subscription is active', 'active', ['void'], 0],
	['the invoice is still open', 'incomplete_expired', ['open'], SETTLE_READS - 1],
	['the invoice is uncollectible', 'incomplete_expired', ['uncollectible'], 0],
	['the invoice was paid', 'incomplete_expired', ['paid'], 0],
	['a new invoice is a draft', 'incomplete', ['draft'], 0],
	['an older invoice is still open', 'canceled', ['void', 'open'], SETTLE_READS - 1],
])('native signup expire: refused, and logged once, when after the close %s', async (_, subscription, invoices, waits) => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.state.onExpire = () => Object.assign(f.state, { session: 'expired', subscription, invoices })
	expect(await f.send()).toBe(503)
	expect(f.close).toHaveBeenCalledTimes(1)
	expect(pause.mock.calls).toEqual(Array.from({ length: waits }, () => [SETTLE_GAP_MS]))
	// The read before the close, then one for each wait and the last.
	expect(f.readPlan).toHaveBeenCalledTimes(2 + waits)
	// The next close finds it already expired: checked once, with no wait, and
	// refused for the same reason.
	expect(await f.send()).toBe(503)
	expect(f.close).toHaveBeenCalledTimes(1)
	expect(pause).toHaveBeenCalledTimes(waits)
	expect(f.readPlan).toHaveBeenCalledTimes(3 + waits)
	const detail = { stripeSubscriptionId: 'sub_declined', subscription, invoices }
	const line = [`${BILLING_ALERTS.signup.payable} ${JSON.stringify(detail)}`]
	expect(log.mock.calls).toEqual([line, line])
})
/** Stripe leaves the plan `incomplete` and the invoice `open` at the close. */
const untouched = { session: 'expired', subscription: 'incomplete', invoices: ['open'] }
const ended = { subscription: 'incomplete_expired', invoices: ['void'] }
it.each([1, 2, SETTLE_READS - 1])(
	'native signup expire: a plan Stripe ends after %i wait(s) is read again until it has, and is expired with no alert',
	async (waits) => {
		const f = declinedSession()
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.state.onExpire = () => Object.assign(f.state, untouched)
		let left = waits
		pause.mockImplementation(async () => {
			left -= 1
			if (left === 0) Object.assign(f.state, ended)
		})
		expect(await f.send()).toEqual({ status: 'expired' })
		expect(pause.mock.calls).toEqual(Array.from({ length: waits }, () => [SETTLE_GAP_MS]))
		expect(f.readPlan).toHaveBeenCalledTimes(2 + waits)
		expect(f.invoices).toHaveBeenCalledTimes(2 + waits)
		expect(log).not.toHaveBeenCalled()
	}
)
it('native signup expire: a payment that lands during the wait is refused at once, never reported expired', async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.state.onExpire = () => Object.assign(f.state, untouched)
	const paid = { subscription: 'active', invoices: ['paid'] }
	pause.mockImplementationOnce(async () => {
		Object.assign(f.state, paid)
	})
	expect(await f.send()).toBe(503)
	// No further wait once it is paid.
	expect(pause).toHaveBeenCalledTimes(1)
	expect(f.readPlan).toHaveBeenCalledTimes(3)
	const detail = { stripeSubscriptionId: 'sub_declined', ...paid }
	expect(log.mock.calls).toEqual([[`${BILLING_ALERTS.signup.payable} ${JSON.stringify(detail)}`]])
})
it('native signup expire: a read that fails during the wait refuses at once, and alerts with what the last read saw', async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.state.onExpire = () => Object.assign(f.state, untouched)
	pause.mockImplementationOnce(async () => {
		f.readPlan.mockRejectedValueOnce(new Error('Stripe is unavailable'))
	})
	expect(await f.send()).toBe(503)
	expect(pause).toHaveBeenCalledTimes(1)
	const detail = { stripeSubscriptionId: 'sub_declined', subscription: 'incomplete', invoices: ['open'] }
	expect(log.mock.calls).toEqual([[`${BILLING_ALERTS.signup.payable} ${JSON.stringify(detail)}`]])
})
it('the settle limits: no new read after 2 s, and 3 s for each re-read', () => {
	expect(SETTLE_LIMIT_MS).toBe(2000)
	expect(SETTLE_READ_TIMEOUT_MS).toBe(3000)
})
it('native signup expire: no new read starts once the time limit has passed, however slow Stripe is', async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.state.onExpire = () => Object.assign(f.state, untouched)
	// Every Stripe read is slow: each one moves the clock past the limit.
	let clock = 0
	vi.spyOn(performance, 'now').mockImplementation(() => clock)
	f.readPlan.mockImplementation(async () => {
		clock += SETTLE_LIMIT_MS + 100
		return { id: 'sub_declined', livemode: true, customer: guest.id, status: f.state.subscription }
	})
	expect(await f.send()).toBe(503)
	expect(pause).toHaveBeenCalledTimes(2)
	// The read before the close, the first after it, and one more: the next
	// would start past the limit.
	expect(f.readPlan).toHaveBeenCalledTimes(3)
	const detail = { stripeSubscriptionId: 'sub_declined', subscription: 'incomplete', invoices: ['open'] }
	expect(log.mock.calls).toEqual([[`${BILLING_ALERTS.signup.payable} ${JSON.stringify(detail)}`]])
})
it('native signup expire: a re-read that never answers is given up after its limit, with one alert', async () => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.state.onExpire = () => Object.assign(f.state, untouched)
	pause.mockImplementationOnce(async () => {
		f.readPlan.mockReturnValueOnce(new Promise(() => {}))
	})
	const reply = f.send()
	await vi.advanceTimersByTimeAsync(SETTLE_READ_TIMEOUT_MS)
	expect(await reply).toBe(503)
	expect(pause).toHaveBeenCalledTimes(1)
	const detail = { stripeSubscriptionId: 'sub_declined', subscription: 'incomplete', invoices: ['open'] }
	expect(log.mock.calls).toEqual([[`${BILLING_ALERTS.signup.payable} ${JSON.stringify(detail)}`]])
})
it('native signup expire: a failed re-read alerts with the re-read before it, not the first', async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	f.state.onExpire = () => Object.assign(f.state, untouched)
	pause
		.mockImplementationOnce(async () => {
			f.state.invoices = ['void']
		})
		.mockImplementationOnce(async () => {
			f.readPlan.mockRejectedValueOnce(new Error('Stripe is unavailable'))
		})
	expect(await f.send()).toBe(503)
	expect(pause).toHaveBeenCalledTimes(2)
	const detail = { stripeSubscriptionId: 'sub_declined', subscription: 'incomplete', invoices: ['void'] }
	expect(log.mock.calls).toEqual([[`${BILLING_ALERTS.signup.payable} ${JSON.stringify(detail)}`]])
})
it('native signup expire: a session another click closed between our reads is waited on as well', async () => {
	const f = declinedSession()
	// Open when first read, then closed elsewhere, part way to settled.
	f.lookup.mockResolvedValueOnce(f.session())
	Object.assign(f.state, { session: 'expired', subscription: 'incomplete', invoices: ['void'] })
	pause.mockImplementationOnce(async () => {
		Object.assign(f.state, ended)
	})
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.close).not.toHaveBeenCalled()
	expect(pause).toHaveBeenCalledTimes(1)
})
it('native signup expire: a retry that is paid during the close, or just before it, is complete', async () => {
	const during = declinedSession()
	const pays = { session: 'complete', subscription: 'active', invoices: ['paid'] }
	during.state.onExpire = () => Object.assign(during.state, pays)
	expect(await during.send()).toEqual({ status: 'complete' })
	expect(during.close).toHaveBeenCalledTimes(1)
	// Read as open, and paid by the time its subscription is read.
	const before = declinedSession()
	before.lookup.mockResolvedValueOnce(before.session())
	Object.assign(before.state, pays)
	expect(await before.send()).toEqual({ status: 'complete' })
	expect(before.close).not.toHaveBeenCalled()
})
it.each([[['paid']], [['open', 'paid']], [['void']], [['draft']], [['uncollectible']]])(
	'native signup expire: an incomplete subscription with invoices %j is never closed',
	async (invoices) => {
		// The invoices are read after the subscription, so a payment can land between.
		const f = declinedSession()
		f.state.invoices = invoices
		expect(await f.send()).toBe(503)
		f.lookup.mockResolvedValueOnce(f.session())
		f.state.session = 'complete'
		expect(await f.send()).toEqual({ status: 'complete' })
		expect(f.close).not.toHaveBeenCalled()
	}
)
it('native signup expire: a close Stripe refuses because another is in flight reports what the session became', async () => {
	const f = declinedSession()
	const busy = new Error('There is another in-progress request using this idempotency key')
	f.close.mockRejectedValueOnce(busy)
	expect(await f.send()).toBe(503)
	// The other close lands before this one looks again.
	f.close.mockImplementationOnce(async () => {
		f.state.onExpire()
		throw busy
	})
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.close).toHaveBeenCalledTimes(2)
})
it('native signup expire: a session another click closed after it was read is reported closed', async () => {
	const f = declinedSession()
	// Read as open, and closed by the other click by the time its subscription is read.
	f.lookup.mockResolvedValueOnce(f.session())
	f.state.onExpire()
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.close).not.toHaveBeenCalled()
})
it("native signup expire: a failed first read after the close raises one alert, with only the session's reference", async () => {
	const f = declinedSession()
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	const onExpire = f.state.onExpire
	f.state.onExpire = () => {
		onExpire()
		f.invoices.mockRejectedValueOnce(new Error('Stripe is unavailable'))
	}
	expect(await f.send()).toBe(503)
	expect(log.mock.calls).toEqual([
		[`${BILLING_ALERTS.signup.unchecked} reference=${supportReference('cs_live_guest')}`],
	])
})
it('native signup expire: a card declined after the session was read is still checked after the close', async () => {
	const f = declinedSession()
	f.lookup.mockResolvedValue({ ...f.session(), subscription: null })
	expect(await f.send()).toEqual({ status: 'expired' })
	expect(f.readPlan).toHaveBeenCalledTimes(1)
	const stuck = declinedSession()
	stuck.lookup.mockResolvedValue({ ...stuck.session(), subscription: null })
	stuck.state.onExpire = () => Object.assign(stuck.state, { session: 'expired' })
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	expect(await stuck.send()).toBe(503)
	expect(log.mock.calls).toEqual([
		[
			`${BILLING_ALERTS.signup.payable} {"stripeSubscriptionId":"sub_declined","subscription":"incomplete","invoices":["open"]}`,
		],
	])
})
it('native signup checkout: a new guest customer and one seat, and the same intent and attempt get the same session', async () => {
	const f = signupFixture()
	for (let i = 0; i < 2; i++) {
		const result = await f.send(signup, signupLive)
		expect(result.status).toBe(200)
		expect(await result.json()).toEqual({
			id: f.signupSession.id,
			url: f.signupSession.url,
			expires_at: f.signupSession.expires_at,
			livemode: true,
		})
	}
	expect(f.createCustomer.mock.calls[0]).toEqual([
		{ email: guestEmail, metadata: signupGuestCustomerMetadata(intentId) },
		{ idempotencyKey: `egghead-signup-customer:${intentId}:2` },
	])
	expect(f.open.mock.calls[0]).toEqual([
		f.params,
		{ idempotencyKey: `egghead-signup-checkout:${intentId}:2` },
	])
	expect(f.createCustomer.mock.calls[1]).toEqual(f.createCustomer.mock.calls[0])
	expect(f.open.mock.calls[1]).toEqual(f.open.mock.calls[0])
	expect(f.params.metadata).not.toHaveProperty('userId')
	// Without an expiry, only the way back differs from what builder has always
	// sent. checkout-way-back.test.ts covers a replay of one that was opened before.
	const metadata = {
		site: 'egghead.io', country: 'US', productId: 'egghead-pro', priceId: 'egghead-pro-annual',
		stripePriceId: 'price_annual', bulk: 'false', egghead_owner: 'cb', egghead_checkout: 'membership-v1',
		egghead_checkout_id: intentId, signup: 'native', signup_intent_id: intentId,
	}
	expect(f.open.mock.calls[0]?.[0]).toStrictEqual({
		mode: 'subscription',
		payment_method_types: ['card'],
		line_items: [{ price: 'price_annual', quantity: 1 }],
		customer: guest.id,
		client_reference_id: intentId,
		metadata,
		subscription_data: { metadata },
		success_url: MEMBERSHIP_ORIGIN + '/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
		cancel_url: MEMBERSHIP_ORIGIN + '/pricing?checkout=individual&plan=annual&cancelled=1',
	})
	expect(f.params.line_items).toEqual([{ price: 'price_annual', quantity: 1 }])
	await f.send({ ...signup, attempt: 3 }, signupLive)
	expect(f.open.mock.calls[2]?.[1]).toEqual({
		idempotencyKey: `egghead-signup-checkout:${intentId}:3`,
	})
	// A customer Stripe returns with any other owner is refused, never used.
	f.createCustomer.mockResolvedValueOnce({ ...guest, metadata: membershipCustomerMetadata(userId) })
	expect((await f.send(signup, signupLive)).status).toBe(503)
	expect(f.open).toHaveBeenCalledTimes(3)
})

it('native signup checkout: a full-price session closes at the expiry web reserved', async () => {
	const f = signupFixture()
	const now = Math.floor(Date.now() / 1000)
	// A whole second, so `now` is the exact edge. afterEach restores the clock.
	vi.spyOn(Date, 'now').mockReturnValue(now * 1000)
	const expiresAt = now + 1860
	f.open.mockResolvedValue({ ...f.signupSession, expires_at: expiresAt })
	for (let i = 0; i < 2; i++) expect((await f.send({ ...signup, expiresAt }, signupLive)).status).toBe(200)
	const metadata = { ...f.params.metadata, signup_attempt: String(signup.attempt) }
	expect(f.open.mock.calls[0]).toEqual([
		{ ...f.params, expires_at: expiresAt, metadata, subscription_data: { metadata } },
		{ idempotencyKey: `egghead-signup-checkout:${intentId}:2` },
	])
	expect(f.open.mock.calls[1]).toEqual(f.open.mock.calls[0])
	// A malformed or past expiry never reaches Stripe, discounted or not.
	const env = { ...signupLive, EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: '1' }
	const discount = { selection: 'sale', key: '0'.repeat(64), snapshot: '{}' }
	// Well formed: only the bad expiry below can earn it a 400.
	expect((await f.send({ ...signup, discount, expiresAt }, env)).status).toBe(503)
	f.provider.mockClear()
	for (const bad of [0, -1, expiresAt + 0.5, String(expiresAt), null, now - 60, now]) {
		expect((await f.send({ ...signup, expiresAt: bad }, signupLive)).status).toBe(400)
		expect((await f.send({ ...signup, discount, expiresAt: bad }, env)).status).toBe(400)
	}
	expect(f.provider).not.toHaveBeenCalled()
	expect(f.open).toHaveBeenCalledTimes(2)
	// Stripe judges its own limits: it still answers a replay with under 30 minutes
	// left, and 24 hours by web's clock can be a little more by this one.
	for (const good of [now + 1, now + 1799, now + 86_400, now + 86_402]) {
		f.open.mockResolvedValue({ ...f.signupSession, expires_at: good })
		expect((await f.send({ ...signup, expiresAt: good }, signupLive)).status).toBe(200)
		expect(f.open.mock.lastCall?.[0]).toMatchObject({ expires_at: good })
	}
	expect(f.open).toHaveBeenCalledTimes(6)
	// A session that would close at any other time is refused, never handed out.
	f.open.mockResolvedValue({ ...f.signupSession, expires_at: now + 86_400 })
	expect((await f.send({ ...signup, expiresAt }, signupLive)).status).toBe(503)
	expect(f.open).toHaveBeenCalledTimes(7)
})

it('stamps a lapsed returner on the session alone, and refuses a session Stripe returns without it', async () => {
	const f = fixture()
	f.open.mockImplementation(async (params: { metadata: Record<string, string> }) => ({
		...f.session,
		metadata: params.metadata,
	}))
	expect((await f.send({ ...sale, lapsedReturner: true }, live)).status).toBe(200)
	const [params] = f.open.mock.calls[0] ?? []
	expect(params).toMatchObject({ metadata: { egghead_lapsed_returner: '1' } })
	expect(params?.subscription_data.metadata).not.toHaveProperty('egghead_lapsed_returner')
	// An ordinary sale is never stamped.
	const plain = fixture()
	expect((await plain.send(sale, live)).status).toBe(200)
	expect(plain.open.mock.calls[0]?.[0].metadata).not.toHaveProperty('egghead_lapsed_returner')
	// Stripe's session must carry exactly the stamp that was asked for.
	const unstamped = fixture()
	expect((await unstamped.send({ ...sale, lapsedReturner: true }, live)).status).not.toBe(200)
	expect((await fixture().send({ ...sale, lapsedReturner: false }, live)).status).toBe(400)
})

it('pins signed-in and guest returns to the configured apex and keeps the portal open through a pause', async () => {
	const f = fixture()
	f.getProfile.mockResolvedValue(apexProfile)
	expect((await f.send({ ...sale, apex: true }, apexLive)).status).toBe(200)
	expect(f.open.mock.calls[0]?.[0]).toMatchObject({
		success_url: apex + '/thanks/subscription?session_id={CHECKOUT_SESSION_ID}',
		cancel_url: apex + '/pricing?checkout=individual&plan=annual&cancelled=1',
	})
	const guestCheckout = signupFixture()
	expect((await guestCheckout.send({ ...signup, apex: true }, apexLive)).status).toBe(200)
	expect(guestCheckout.open.mock.calls[0]?.[0]).toMatchObject({
		success_url: apex + '/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
		cancel_url: apex + '/pricing?checkout=individual&plan=annual&cancelled=1',
	})
	f.plans.mockResolvedValue({ has_more: false, data: [f.plan] })
	const paused = { ...apexLive, EGGHEAD_MEMBERSHIP_SALES: undefined }
	expect((await f.send({ ...portal, apex: true }, paused)).status).toBe(200)
	expect(f.openPortal.mock.calls[0]?.[0]).toMatchObject({ return_url: apex + '/profile' })
})

it('refuses cross-domain operations, caller URLs, invalid configuration and preview before Stripe', async () => {
	const f = fixture()
	for (const operation of [sale, signup, portal]) {
		expect((await f.send(operation, apexLive)).status).toBe(503)
		const requested = { ...operation, apex: true }
		expect((await f.send(requested, signupLive)).status).toBe(503)
		expect((await f.send({ ...requested, origin: apex }, apexLive)).status).toBe(400)
		expect((await f.send(requested, { ...apexLive, VERCEL_ENV: 'preview' })).status).toBe(404)
		for (const origin of ['', 'https://beta.egghead.io', 'https://egghead.io/', 'https://egghead.io.example.invalid']) {
			expect((await f.send(requested, { ...apexLive, EGGHEAD_MEMBERSHIP_ORIGIN: origin })).status).toBe(503)
		}
	}
	expect(f.provider).not.toHaveBeenCalled()
})

it('provisions a distinct apex portal without modifying the pilot or trusting its profile', async () => {
	const f = fixture()
	expect((await f.send({ ...sale, apex: true }, apexLive)).status).toBe(503)
	expect(f.open).not.toHaveBeenCalled()
	f.listProfiles.mockResolvedValue({ data: [f.existing, profile], has_more: false })
	f.createProfile.mockResolvedValue(apexProfile)
	f.getProfile.mockResolvedValue(apexProfile)
	expect((await f.provision({ ...setup, EGGHEAD_MEMBERSHIP_ORIGIN: apex })).status).toBe(200)
	expect(f.createProfile.mock.calls[0]?.[0]).toMatchObject({
		default_return_url: apex + '/profile',
		metadata: apexProfile.metadata,
	})
})

const teamLive: Environment = { ...signupLive, EGGHEAD_TEAM_CHECKOUT_ENABLED: '1' }
const pausedTeam: Environment = {
	...live,
	EGGHEAD_MEMBERSHIP_SALES: undefined,
	EGGHEAD_TEAM_CHECKOUT_ENABLED: undefined,
}
for (const signedIn of [true, false]) {
	const flow = signedIn ? 'signed-in' : 'guest'
	it(`team ${flow}: signed origin must match both Stripe return URLs and the portal`, async () => {
		const f = teamFixture(signedIn)
		const env = { ...teamLive, EGGHEAD_MEMBERSHIP_ORIGIN: apex }
		const request = { ...f.input, apex: true }
		expect((await f.send(request, teamLive)).status).toBe(503)
		expect((await f.send(f.input, env)).status).toBe(503)
		expect(f.provider).not.toHaveBeenCalled()
		expect((await f.send(request, env)).status).toBe(503)
		expect(f.open).not.toHaveBeenCalled()
		f.getProfile.mockResolvedValue(apexProfile)
		expect((await f.send(request, env)).status).toBe(200)
		expect(f.open.mock.calls[0]?.[0]).toMatchObject({
			success_url: apex + (signedIn ? '/thanks/subscription' : '/signup/thanks') + '?session_id={CHECKOUT_SESSION_ID}',
			cancel_url: apex + '/pricing?checkout=team&interval=annual&quantity=5&cancelled=1',
		})
	})
	it(`team ${flow}: retries use the reserved keys, resume reads only, cleanup survives a pause`, async () => {
		for (const interval of ['monthly', 'quarterly', 'annual'] as const) {
			for (const quantity of [2, 5, 100]) {
				const f = teamFixture(signedIn, interval, quantity)
				for (const input of [f.input, f.input, f.resume]) {
					const response = await f.send(input, teamLive)
					expect(response.status).toBe(200)
					expect(await response.json()).toEqual({
						id: f.session.id,
						url: f.session.url,
						expires_at: f.input.expiresAt,
						livemode: true,
						orderKey: f.input.orderKey,
						customerId: f.buyer.id,
					})
				}
				expect(f.readPrice).toHaveBeenCalledWith(f.price.id, { expand: ['tiers'] })
				expect(f.open).toHaveBeenCalledTimes(2)
				expect(f.open.mock.calls[0]).toEqual([
					f.params,
					{
						idempotencyKey: signedIn
							? 'egghead-subscription-checkout:' + id
							: 'egghead-signup-checkout:' + intentId + ':2',
					},
				])
				expect(f.open.mock.calls[1]).toEqual(f.open.mock.calls[0])
				expect(f.createCustomer).toHaveBeenCalledTimes(signedIn ? 0 : 2)
				if (!signedIn) expect(f.createCustomer.mock.calls[1]).toEqual(f.createCustomer.mock.calls[0])
				expect(f.params.line_items).toEqual([{ price: f.price.id, quantity }])
				expect(f.params.payment_method_types).toEqual(['card'])
				expect(f.params.subscription_data).toEqual({ metadata: f.params.metadata })
				expect(f.params).not.toHaveProperty('discounts')
				expect(f.params).not.toHaveProperty('allow_promotion_codes')
				expect(f.params.cancel_url).toContain(
					'/pricing?checkout=team&interval=' + interval + '&quantity=' + quantity
				)
				expect(await (await f.send(f.cleanup, pausedTeam)).json()).toEqual({ status: 'expired' })
				expect(f.close).toHaveBeenCalledTimes(1)
			}
		}
	})
	it(`team ${flow}: a rotated annual price blocks new starts but the original session can expire`, async () => {
		const f = teamFixture(signedIn)
		expect((await f.send(f.input, teamLive)).status).toBe(200)
		const rotated = { ...teamLive, EGGHEAD_PRO_ANNUAL_PRICE: 'price_rotated' }
		expect((await f.send(f.input, rotated)).status).toBe(503)
		expect(await (await f.send(f.cleanup, rotated)).json()).toEqual({ status: 'expired' })
		expect(f.close).toHaveBeenCalledTimes(1)
	})
	it(`team ${flow}: refuses unsigned changes, invalid terms, extra fields and paused starts`, async () => {
		const f = teamFixture(signedIn)
		for (const flag of [undefined, 'true', '0']) {
			for (const input of [f.input, f.resume])
				expect((await f.send(input, { ...teamLive, EGGHEAD_TEAM_CHECKOUT_ENABLED: flag })).status).toBe(503)
		}
		expect((await f.send(f.input, { ...teamLive, EGGHEAD_MEMBERSHIP_SALES: '0' })).status).toBe(503)
		if (!signedIn)
			expect((await f.send(f.input, { ...teamLive, EGGHEAD_NATIVE_SIGNUP_ENABLED: '0' })).status).toBe(503)
		for (const patch of [
			...[1, 101, 1.5, 6, '5'].map((quantity) => ({ quantity })),
			{ orderKey: 'a'.repeat(64) },
			{ discount: 'none' },
			{ discounts: [] },
			{ coupon: 'x' },
			{ promotion_code: 'x' },
			{ allow_promotion_codes: true },
			{ adjustable_quantity: true },
			{ payment_method_types: ['cashapp'] },
			{ success_url: 'https://wrong.invalid' },
			...[
				{ quantity: 1 },
				{ totalCents: 1 },
				{ mode: 'test' },
				{ discount: 'ppp' },
				{ unitCents: 1 },
				{ coupon: 'x' },
				{ site: 'wrong' },
			].map((change) => ({ quote: { ...f.input.quote, ...change } })),
		])
			expect((await f.send({ ...f.input, ...patch }, teamLive)).status).toBe(400)
		const request = signed(f.input)
		const changed = new Request(request.url, {
			method: 'POST',
			headers: request.headers,
			body: JSON.stringify({ ...f.input, quantity: 6 }),
		})
		expect((await handleMembershipRequest(changed, MEMBER_PATH, f.provider, teamLive)).status).toBe(401)
		expect(f.provider).not.toHaveBeenCalled()
	})
	it(`team ${flow}: checks the full offer and customer before creating checkout`, async () => {
		const f = teamFixture(signedIn)
		const { price } = f
		for (const change of [
			{ tiers: price.tiers.slice(1) },
			{ tiers_mode: 'graduated' },
			{ active: false },
			{ transform_quantity: { divide_by: 2 } },
			{ currency: 'eur' },
			{ product: 'prod_other' },
			{ metadata: { site: 'wrong' } },
			{ livemode: false },
			{ type: 'one_time' },
			...[{ interval_count: 2 }, { usage_type: 'metered' }, { trial_period_days: 1 }].map((patch) => ({
				recurring: { ...price.recurring, ...patch },
			})),
			...[
				{ flat_amount: 1 },
				{ flat_amount_decimal: '0.001' },
				{ unit_amount_decimal: '8200.001' },
				{ unit_amount: 1 },
				{ up_to: 200 },
			].map((patch) => ({
				tiers: price.tiers.map((tier, i) => (i === 6 ? { ...tier, ...patch } : tier)),
			})),
		]) {
			f.readPrice.mockResolvedValueOnce({ ...price, ...change })
			expect((await f.send(f.input, teamLive)).status).toBe(503)
		}
		f.readProduct.mockResolvedValueOnce({
			id: price.product,
			active: true,
			livemode: true,
			metadata: { site: 'wrong' },
		})
		expect((await f.send(f.input, teamLive)).status).toBe(503)
		expect(f.createCustomer).not.toHaveBeenCalled()
		for (const patch of [
			{ discount: {} },
			{ balance: -1 },
			{ metadata: { ...f.buyer.metadata, organizationId } },
		]) {
			f.readCustomer.mockResolvedValueOnce({ ...f.buyer, ...patch })
			expect((await f.send(f.input, teamLive)).status).toBe(503)
		}
		expect(f.open).not.toHaveBeenCalled()
	})
	it(`team ${flow}: rejects mismatched creation, reuse and expiry evidence`, async () => {
		const f = teamFixture(signedIn)
		const { session, line } = f
		for (const patch of [
			{ customer: 'cus_other' },
			{ livemode: false },
			{ mode: 'payment' },
			{ payment_status: 'paid' },
			{ subscription: 'sub_other' },
			{ client_reference_id: 'other' },
			{ url: 'https://wrong.invalid' },
			{ payment_method_types: ['card', 'link'] },
			{ amount_total: 1 },
			{ currency: 'eur' },
			{ expires_at: session.created + 86400 },
			{ allow_promotion_codes: true },
			{ discounts: [{}] },
			{ coupon: 'x' },
			{ promotion_code: 'x' },
			{ total_details: { ...session.total_details, amount_discount: 1 } },
			{ metadata: { ...session.metadata, orderKey: 'other' } },
			{ metadata: { ...session.metadata, extra: 'x' } },
			{ line_items: { has_more: true, data: [line] } },
			{ line_items: { has_more: false, data: [line, line] } },
			...[
				{ quantity: 1 },
				{ amount_total: 1 },
				{ adjustable_quantity: { enabled: true } },
				{ price: { ...line.price, id: 'price_wrong' } },
				{ discounts: [{}] },
			].map((change) => ({ line_items: { has_more: false, data: [{ ...line, ...change }] } })),
		]) {
			const wrong = { ...session, ...patch }
			f.open.mockResolvedValueOnce(wrong)
			expect((await f.send(f.input, teamLive)).status).toBe(503)
			f.lookup.mockResolvedValueOnce(wrong)
			expect((await f.send(f.resume, teamLive)).status).toBe(503)
			f.lookup.mockResolvedValueOnce(wrong)
			expect((await f.send(f.cleanup, pausedTeam)).status).toBe(503)
		}
		expect(f.close).not.toHaveBeenCalled()
	})
	it(`team ${flow}: stale replay and expiry races cannot redirect or release a paid attempt`, async () => {
		const f = teamFixture(signedIn)
		f.lookup.mockResolvedValueOnce(null)
		expect((await f.send(f.resume, teamLive)).status).toBe(503)
		expect(f.open).not.toHaveBeenCalled()
		expect(f.createCustomer).not.toHaveBeenCalled()
		const paid = {
			...f.session,
			url: null,
			status: 'complete',
			payment_status: 'paid',
			subscription: 'sub_paid',
		}
		f.lookup.mockResolvedValueOnce(paid)
		expect((await f.send(f.input, teamLive)).status).toBe(503)
		f.lookup.mockResolvedValueOnce(paid)
		expect(await (await f.send(f.cleanup, pausedTeam)).json()).toEqual({ status: 'complete' })
		expect(f.close).not.toHaveBeenCalled()
		f.close.mockRejectedValue(new Error('Unavailable'))
		f.lookup.mockResolvedValueOnce(f.session).mockResolvedValueOnce(paid)
		expect(await (await f.send(f.cleanup, pausedTeam)).json()).toEqual({ status: 'complete' })
		expect((await f.send(f.cleanup, pausedTeam)).status).toBe(503)
		if (!signedIn) {
			expect(
				(
					await f.send(
						{ action: 'signup-expire', signupIntentId: intentId, sessionId: f.session.id },
						signupLive
					)
				).status
			).toBe(503)
		}
		expect(f.close).toHaveBeenCalledTimes(2)
	})
}

it.each(['annual', 'quarterly', 'monthly'] as const)(
	'validates the %s offer independently and sends one card-only discount',
	async (interval) => {
		const { send, open, session, readCoupon, provider, getProfile } = fixture(interval)
		const row = {
			selection: 'coupon:SAVE',
			coupon: 'synthetic',
			interval,
			amount: { percentOff: 20 },
			expiresAt: null,
			duration: { kind: 'repeating', months: 6 },
		} satisfies DiscountRow
		const env = {
			...live,
			EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: '1',
		}
		const terms = resolveDiscount(row.selection, interval, sale.country, [row], env)
		if (!terms) throw new Error('Missing discount')
		const discount = { selection: row.selection, key: discountKey(terms), snapshot: JSON.stringify(terms) }
		const request = {
			...sale,
			priceId: 'egghead-pro-' + interval,
			stripePriceId: 'price_' + interval,
			discount,
		}
		expect((await send(request)).status).toBe(503)
		const apexRequest = { ...request, apex: true }
		expect((await send(apexRequest, apexLive)).status).toBe(503)
		expect((await send(apexRequest, env)).status).toBe(503)
		expect((await send({ ...request, discount: { ...discount, total: 1 } }, env)).status).toBe(400)
		expect((await send({ ...signup, discount }, signupLive)).status).toBe(503)
		expect(provider).not.toHaveBeenCalled()
		expect((await send({ ...request, country: 'SK' }, env)).status).toBe(503)
		const coupon = {
			id: row.coupon,
			valid: true,
			livemode: true,
			redeem_by: null,
			amount_off: null,
			currency: null,
			percent_off: 20,
			duration: 'repeating',
			duration_in_months: 6,
		}
		readCoupon.mockResolvedValueOnce({ ...coupon, duration_in_months: 3 }).mockResolvedValue(coupon)
		expect((await send(request, env)).status).toBe(503)
		expect(open).not.toHaveBeenCalled()
		const metadata = { ...session.metadata, egghead_discount: JSON.stringify(terms) }
		const result = {
			...session,
			created: 1234,
			payment_method_types: ['card'],
			metadata,
			amount_subtotal: terms.subtotal,
			amount_total: terms.total,
			total_details: { amount_discount: terms.subtotal - terms.total, amount_tax: 0 },
		}
		open.mockResolvedValueOnce({ ...result, amount_total: terms.total + 1 }).mockResolvedValue(result)
		expect((await send(request, env)).status).toBe(503)
		expect((await send(request, env)).status).toBe(200)
		expect(open.mock.calls[1]).toEqual(open.mock.calls[0])
		expect(open.mock.calls[1]?.[0]).toMatchObject({
			discounts: [{ coupon: row.coupon }],
			payment_method_types: ['card'],
			line_items: [{ price: request.stripePriceId, quantity: 1 }],
			metadata,
			subscription_data: { metadata },
		})
		expect(open.mock.calls[1]?.[0]).not.toHaveProperty('allow_promotion_codes')

		getProfile.mockResolvedValue(apexProfile)
		expect((await send(apexRequest, { ...env, EGGHEAD_MEMBERSHIP_ORIGIN: apex })).status).toBe(200)
		expect(open.mock.calls[2]?.[0]).toMatchObject({
			discounts: [{ coupon: row.coupon }],
			success_url: apex + '/thanks/subscription?session_id={CHECKOUT_SESSION_ID}',
			cancel_url: `${apex}/pricing?checkout=individual&plan=${interval}&cancelled=1&coupon=SAVE`,
		})
	}
)

it('binds a signed guest request to both switches, the offer, coupon and exact card total', async () => {
	const f = signupFixture()
	const row = {
		selection: 'sale', interval: 'annual', coupon: 'synthetic', amount: { percentOff: 20 },
		duration: { kind: 'repeating', months: 15 }, expiresAt: null,
	} satisfies DiscountRow
	const env = {
		...signupLive,
		EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: '1',
	}
	const terms = resolveDiscount(row.selection, 'annual', signup.country, [row], env)
	if (!terms) throw new Error('Missing discount')
	const discount = { selection: row.selection, key: discountKey(terms), snapshot: JSON.stringify(terms) }
	// Exactly what live web asks for: 24 hours by its clock, here 2 seconds ahead.
	const webNow = Date.now()
	vi.spyOn(Date, 'now').mockReturnValue(webNow - 2000)
	const request = { ...signup, discount, expiresAt: Math.floor(webNow / 1000) + 86_400 }
	expect((await f.send(request, signupLive)).status).toBe(503)
	expect((await f.send(request, { ...env, EGGHEAD_NATIVE_SIGNUP_ENABLED: undefined })).status).toBe(503)
	expect((await f.send({ ...request, discount: { ...discount, total: 1 } }, env)).status).toBe(400)
	expect(f.provider).not.toHaveBeenCalled()
	const missing = { selection: discount.selection, key: discount.key }
	expect((await f.send({ ...request, discount: missing }, env)).status).toBe(400)
	for (const patch of [{ total: 1 }, { coupon: 'other' }, { expiresAt: 1 }]) {
		const altered = { ...discount, snapshot: JSON.stringify({ ...terms, ...patch }) }
		expect((await f.send({ ...request, discount: altered }, env)).status).toBe(503)
	}
	expect((await f.send({ ...request, country: 'SK' }, env)).status).toBe(503)
	const coupon = {
		id: row.coupon, valid: true, livemode: true, redeem_by: null, amount_off: null,
		currency: null, percent_off: 20, duration: 'repeating', duration_in_months: 15,
	}
	f.readCoupon.mockResolvedValueOnce({ ...coupon, duration_in_months: 12 }).mockResolvedValue(coupon)
	expect((await f.send(request, env)).status).toBe(503)
	expect(f.createCustomer).not.toHaveBeenCalled()
	const metadata = { ...f.params.metadata, signup_attempt: String(signup.attempt), egghead_discount: JSON.stringify(terms) }
	const session = {
		...f.signupSession, metadata, created: 1234, payment_method_types: ['card'],
		expires_at: request.expiresAt, amount_subtotal: terms.subtotal, amount_total: terms.total,
		total_details: { amount_discount: terms.subtotal - terms.total, amount_tax: 0 },
	}
	f.readCustomer.mockResolvedValueOnce({ ...guest, balance: 1 })
	expect(await (await f.send(request, env)).json()).toEqual({ kind: 'refused', reason: 'debit-balance' })
	expect(f.open).not.toHaveBeenCalled()
	f.open.mockResolvedValueOnce({ ...session, amount_total: terms.subtotal }).mockResolvedValue(session)
	expect((await f.send(request, env)).status).toBe(503)
	expect((await f.send(request, env)).status).toBe(200)
	expect(f.open.mock.calls[1]).toEqual(f.open.mock.calls[0])
	expect(f.open.mock.calls[1]?.[0]).toEqual({
		...f.params, expires_at: request.expiresAt, discounts: [{ coupon: row.coupon }], metadata, subscription_data: { metadata },
	})
	// Without an expiry it keeps the attempt stamp, as it always has.
	expect((await f.send({ ...signup, discount }, env)).status).toBe(200)
	expect(f.open.mock.calls[2]?.[0]).toStrictEqual({
		...f.params, discounts: [{ coupon: row.coupon }], metadata, subscription_data: { metadata },
	})
	// One that would close at another time is refused here too.
	f.open.mockResolvedValue({ ...session, expires_at: request.expiresAt - 1 })
	expect((await f.send(request, env)).status).toBe(503)
	expect(f.open).toHaveBeenCalledTimes(4)
})

it.each([false, true])('accepts individual checkout with returnTo present=%s on both configured origins', async (withReturn) => {
	const suffix = withReturn ? '&returnTo=%2Flessons%2Fintro~123' : ''
	for (const isApex of [false, true]) {
		const f = fixture()
		if (isApex) f.getProfile.mockResolvedValue(apexProfile)
		const origin = isApex ? apex : MEMBERSHIP_ORIGIN
		const request = {
			...sale,
			...(isApex ? { apex: true } : {}),
			...(withReturn ? { returnTo: '/lessons/intro~123' } : {}),
		}
		expect((await f.send(request, isApex ? apexLive : live)).status).toBe(200)
		expect(f.open.mock.calls[0]?.[0]).toMatchObject({
			success_url: origin + '/thanks/subscription?session_id={CHECKOUT_SESSION_ID}' + suffix,
			cancel_url: origin + '/pricing?checkout=individual&plan=annual&cancelled=1' + suffix,
			metadata: f.order.metadata,
		})
	}
})

/** The team session after a declined card, or with a bank prompt still waiting. */
function declinedTeam(signedIn: boolean) {
	const f = teamFixture(signedIn)
	const state = {
		session: 'open',
		subscription: 'incomplete',
		invoices: ['open'],
		/** Runs as the expire reaches Stripe. */
		onExpire: () => {
			state.session = 'expired'
			state.subscription = 'incomplete_expired'
			state.invoices = ['void']
		},
	}
	const session = () => ({
		...f.session,
		status: state.session,
		payment_status: state.session === 'complete' ? 'paid' : 'unpaid',
		url: state.session === 'open' ? f.session.url : null,
		subscription: 'sub_declined',
	})
	const plan = () => ({
		id: 'sub_declined',
		livemode: true,
		customer: f.buyer.id,
		metadata: f.params.metadata,
		status: state.subscription,
	})
	f.lookup.mockImplementation(async () => session())
	f.plans.mockImplementation(async () => ({ data: [plan()], has_more: false }))
	f.readPlan.mockImplementation(async () => plan())
	f.invoices.mockImplementation(async () => ({
		has_more: false,
		data: state.invoices.map((status) => ({ livemode: true, subscription: 'sub_declined', status })),
	}))
	f.close.mockImplementation(async () => {
		state.onExpire()
		if (state.session !== 'expired') throw new Error('This Checkout Session is no longer open')
		return session()
	})
	const cleanup = async () => {
		const reply = await f.send(f.cleanup, pausedTeam)
		return reply.ok ? reply.json() : reply.status
	}
	return { ...f, state, session, plan, cleanup }
}
// Log alerts and CHECKOUT.md match on these words.
it('the billing alert codes do not change', () => {
	expect(BILLING_ALERTS).toEqual({
		signup: {
			payable: '[signup] Expired signup checkout may still be payable alert=signup-expired-still-payable',
			forbidden: '[signup] Stripe key cannot read invoices alert=signup-invoices-forbidden',
			unchecked:
				'[signup] Closed, or may have closed, a signup checkout, but could not check it alert=signup-closed-unchecked',
		},
		team: {
			payable: '[team] Expired team checkout may still be payable alert=team-expired-still-payable',
			forbidden: '[team] Stripe key cannot read invoices alert=team-invoices-forbidden',
			unchecked:
				'[team] Closed, or may have closed, a team checkout, but could not check it alert=team-closed-unchecked',
		},
		individual: {
			payable:
				'[checkout] Expired individual checkout may still be payable alert=individual-expired-still-payable',
			forbidden: '[checkout] Stripe key cannot read invoices alert=individual-invoices-forbidden',
			unchecked:
				'[checkout] Closed, or may have closed, an individual checkout, but could not check it alert=individual-closed-unchecked',
		},
	})
})
for (const signedIn of [true, false]) {
	const flow = signedIn ? 'signed-in' : 'guest'
	it(`team ${flow}: a declined card gets the same page back, without reading an invoice`, async () => {
		const f = declinedTeam(signedIn)
		const reply = await f.send(f.resume, teamLive)
		expect(reply.status).toBe(200)
		expect(await reply.json()).toMatchObject({ id: f.session().id, url: f.session().url })
		expect(f.open).not.toHaveBeenCalled()
		expect(f.close).not.toHaveBeenCalled()
		expect(f.invoices).not.toHaveBeenCalled()
	})
	it(`team ${flow}: the page is not handed back beside any other plan, or once this one has moved on`, async () => {
		const f = declinedTeam(signedIn)
		const plan = f.plan()
		for (const data of [
			[],
			[{ ...plan, status: 'active' }],
			[{ ...plan, status: 'incomplete_expired' }],
			[plan, { ...plan, id: 'sub_other' }],
			[plan, { ...plan, id: 'sub_other', status: 'active' }],
			[{ ...plan, metadata: { ...plan.metadata, egghead_owner: 'rails' } }],
		]) {
			f.plans.mockResolvedValueOnce({ data, has_more: false })
			expect((await f.send(f.resume, teamLive)).status).toBe(503)
		}
		// More plans than one page may hide another.
		f.plans.mockResolvedValueOnce({ data: [plan], has_more: true })
		expect((await f.send(f.resume, teamLive)).status).toBe(503)
		// A new attempt has no page to go back to, so an unfinished plan still blocks it.
		expect((await f.send(f.input, teamLive)).status).toBe(503)
		expect(f.open).not.toHaveBeenCalled()
		// Nor can a session just created already have a tried card.
		f.plans.mockResolvedValueOnce({ data: [], has_more: false })
		expect((await f.send(f.input, teamLive)).status).toBe(503)
		expect(f.open).toHaveBeenCalledTimes(1)
	})
	it(`team ${flow}: a declined session is closed, then read back, and a second close checks it again`, async () => {
		const f = declinedTeam(signedIn)
		expect(await f.cleanup()).toEqual({ status: 'expired' })
		expect(f.close).toHaveBeenCalledTimes(1)
		expect(f.readPlan).toHaveBeenCalledTimes(2)
		expect(f.invoices).toHaveBeenCalledTimes(2)
		expect(await f.cleanup()).toEqual({ status: 'expired' })
		expect(f.close).toHaveBeenCalledTimes(1)
		expect(f.readPlan).toHaveBeenCalledTimes(3)
	})
	it(`team ${flow}: a close that fails, then a read that fails, raises the unchecked alert`, async () => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.state.onExpire = () => {
			f.lookup.mockRejectedValueOnce(new Error('Stripe is unavailable'))
		}
		expect(await f.cleanup()).toBe(503)
		expect(log.mock.calls).toEqual([
			[`${BILLING_ALERTS.team.unchecked} reference=${supportReference(f.session().id)} closeType=none closeCode=none`],
		])
	})
	it(`team ${flow}: a close whose connection failed, read still open, fails the click with the unchecked alert`, async () => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.close.mockRejectedValueOnce(connectionLost())
		expect(await f.cleanup()).toBe(503)
		expect(f.state.session).toBe('open')
		expect(log.mock.calls).toEqual([
			[
				`${BILLING_ALERTS.team.unchecked} reference=${supportReference(f.session().id)} closeType=StripeConnectionError closeCode=none`,
			],
		])
	})
	it(`team ${flow}: no close starts once the reads before it took more than 9 s`, async () => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		let clock = 0
		vi.spyOn(performance, 'now').mockImplementation(() => clock)
		f.lookup.mockImplementationOnce(async () => {
			clock += CLOSE_START_LIMIT_MS + 1
			return f.session()
		})
		expect(await f.cleanup()).toBe(503)
		expect(f.close).not.toHaveBeenCalled()
		expect(log).not.toHaveBeenCalled()
	})
	it(`team ${flow}: a failed close is tried again on the next click, never replayed from a key`, async () => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		// Stripe fails the close and the session stays open.
		f.close.mockRejectedValueOnce(Object.assign(new Error('Stripe is unavailable'), { type: 'StripeAPIError' }))
		expect(await f.cleanup()).toBe(503)
		expect(f.state.session).toBe('open')
		// The next click reaches Stripe again and closes it.
		expect(await f.cleanup()).toEqual({ status: 'expired' })
		expect(f.close).toHaveBeenCalledTimes(2)
		// No key of ours, so Stripe has no stored failure to replay: only the
		// close's time limit and no retry.
		for (const call of f.close.mock.calls) expect(call[2]).toEqual(CLOSE_REQUEST)
		// A 500 doesn't say whether that close took effect: one alert, for the
		// first click only.
		expect(log.mock.calls).toEqual([
			[
				`${BILLING_ALERTS.team.unchecked} reference=${supportReference(f.session().id)} closeType=StripeAPIError closeCode=none`,
			],
		])
	})
	it(`team ${flow}: a failed first read after the close raises one alert, with only the session's reference`, async () => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		const onExpire = f.state.onExpire
		f.state.onExpire = () => {
			onExpire()
			f.invoices.mockRejectedValueOnce(new Error('Stripe is unavailable'))
		}
		expect(await f.cleanup()).toBe(503)
		expect(log.mock.calls).toEqual([
			[`${BILLING_ALERTS.team.unchecked} reference=${supportReference(f.session().id)}`],
		])
	})
	it(`team ${flow}: a session whose subscription or invoice has moved on is never closed`, async () => {
		for (const patch of [
			{ subscription: 'active' },
			{ subscription: 'incomplete_expired', invoices: ['void'] },
			{ invoices: ['paid'] },
			{ invoices: ['open', 'paid'] },
			{ invoices: [] },
		]) {
			const f = declinedTeam(signedIn)
			Object.assign(f.state, patch)
			expect(await f.cleanup()).toBe(503)
			expect(f.close).not.toHaveBeenCalled()
		}
		// Read as open, and paid by the time its subscription is read.
		const paid = declinedTeam(signedIn)
		paid.lookup.mockResolvedValueOnce(paid.session())
		Object.assign(paid.state, { session: 'complete', subscription: 'active', invoices: ['paid'] })
		expect(await paid.cleanup()).toEqual({ status: 'complete' })
		expect(paid.close).not.toHaveBeenCalled()
	})
	it(`team ${flow}: a declined card retried and paid during the close is complete`, async () => {
		const f = declinedTeam(signedIn)
		f.state.onExpire = () =>
			Object.assign(f.state, { session: 'complete', subscription: 'active', invoices: ['paid'] })
		expect(await f.cleanup()).toEqual({ status: 'complete' })
		expect(f.close).toHaveBeenCalledTimes(1)
	})
	it.each([
		['incomplete', ['open'], SETTLE_READS - 1],
		['incomplete', ['void'], SETTLE_READS - 1],
		['incomplete_expired', ['open'], SETTLE_READS - 1],
		['incomplete_expired', ['uncollectible'], 0],
		['incomplete', ['draft'], 0],
		['incomplete', ['paid'], 0],
		['incomplete', [null], 0],
		['canceled', ['void', 'open'], SETTLE_READS - 1],
		['active', ['paid'], 0],
	])(`team ${flow}: an expired session with a %s subscription and invoices %j is refused, and logged once`, async (subscription, invoices, waits) => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		// Closed by us, then found expired.
		f.state.onExpire = () => Object.assign(f.state, { session: 'expired', subscription, invoices })
		for (let i = 0; i < 2; i++) expect(await f.cleanup()).toBe(503)
		expect(f.close).toHaveBeenCalledTimes(1)
		// Only the close that just closed it waits; the second finds it expired.
		expect(pause).toHaveBeenCalledTimes(waits)
		const detail = { stripeSubscriptionId: 'sub_declined', subscription, invoices }
		const line = [`${BILLING_ALERTS.team.payable} ${JSON.stringify(detail)}`]
		expect(log.mock.calls).toEqual([line, line])
	})
	it.each([1, SETTLE_READS - 1])(`team ${flow}: a plan Stripe ends after %i wait(s) is read again until it has, and is expired with no alert`, async (waits) => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.state.onExpire = () =>
			Object.assign(f.state, { session: 'expired', subscription: 'incomplete', invoices: ['open'] })
		let left = waits
		pause.mockImplementation(async () => {
			left -= 1
			if (left === 0) Object.assign(f.state, { subscription: 'incomplete_expired', invoices: ['void'] })
		})
		expect(await f.cleanup()).toEqual({ status: 'expired' })
		expect(pause.mock.calls).toEqual(Array.from({ length: waits }, () => [SETTLE_GAP_MS]))
		expect(f.readPlan).toHaveBeenCalledTimes(2 + waits)
		expect(log).not.toHaveBeenCalled()
	})
	it(`team ${flow}: a payment that lands during the wait is refused at once, never reported expired`, async () => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.state.onExpire = () =>
			Object.assign(f.state, { session: 'expired', subscription: 'incomplete', invoices: ['open'] })
		pause.mockImplementationOnce(async () => {
			Object.assign(f.state, { subscription: 'active', invoices: ['paid'] })
		})
		expect(await f.cleanup()).toBe(503)
		expect(pause).toHaveBeenCalledTimes(1)
		expect(f.readPlan).toHaveBeenCalledTimes(3)
		const detail = { stripeSubscriptionId: 'sub_declined', subscription: 'active', invoices: ['paid'] }
		expect(log.mock.calls).toEqual([[`${BILLING_ALERTS.team.payable} ${JSON.stringify(detail)}`]])
	})
	it(`team ${flow}: a session another click closed between our reads is waited on as well`, async () => {
		const f = declinedTeam(signedIn)
		// Open when first read, then closed elsewhere, part way to settled.
		f.lookup.mockResolvedValueOnce(f.session())
		Object.assign(f.state, { session: 'expired', subscription: 'incomplete', invoices: ['void'] })
		pause.mockImplementationOnce(async () => {
			Object.assign(f.state, { subscription: 'incomplete_expired', invoices: ['void'] })
		})
		expect(await f.cleanup()).toEqual({ status: 'expired' })
		expect(f.close).not.toHaveBeenCalled()
		expect(pause).toHaveBeenCalledTimes(1)
	})
	it(`team ${flow}: a key that cannot read invoices closes nothing, and says so`, async () => {
		const f = declinedTeam(signedIn)
		const log = vi.spyOn(console, 'error').mockImplementation(() => {})
		f.invoices.mockRejectedValueOnce(new sdk.errors.StripePermissionError({ message: 'rk_live_x' }))
		expect(await f.cleanup()).toBe(503)
		expect(log.mock.calls).toEqual([[BILLING_ALERTS.team.forbidden]])
		f.invoices.mockRejectedValueOnce(new Error('Stripe is unavailable'))
		expect(await f.cleanup()).toBe(503)
		expect(log).toHaveBeenCalledTimes(1)
		expect(f.close).not.toHaveBeenCalled()
	})
}

it.each([true, false])('team checkout: builder allows up to five minutes over Stripe\'s minimum, signed in %s', async (signedIn) => {
	const now = Math.floor(Date.now() / 1000)
	vi.spyOn(Date, 'now').mockReturnValue(now * 1000)
	expect(CHECKOUT_SESSION_SECONDS).toBe(35 * 60)
	// How far off the expiry is when it reaches the builder, how much later Stripe
	// makes the session, and whether the buyer gets it.
	for (const [left, late, opens] of [
		// The limit, and web's clock 15 seconds ahead, but no more.
		[2100, 0, true],
		[2115, 0, true],
		[2116, 0, false],
		// Five minutes lost on the way, but no more.
		[2100, 300, true],
		[2100, 301, false],
		// What web pinned until it moved to 35 minutes.
		[1860, 0, true],
		[1860, 60, true],
	] as const) {
		const f = teamFixture(signedIn)
		const input = { ...f.input, expiresAt: now + left }
		const session = { ...f.session, created: now + late, expires_at: now + left }
		f.open.mockResolvedValue(session)
		f.lookup.mockResolvedValue(session)
		const label = `${left} left, ${late} late`
		expect((await f.send(input, teamLive)).status, label).toBe(opens ? 200 : 503)
		// Too far off is refused before Stripe is asked for anything.
		expect(f.open, label).toHaveBeenCalledTimes(left > 2115 ? 0 : 1)
	}
})

// CHECKOUT.md, "Rolling back?": waiting for a session to close doesn't help,
// because its whole length is checked however long ago it closed.
it.each([true, false])('team checkout: a buyer who left a 35-minute session days ago can still be released, signed in %s', async (signedIn) => {
	const f = teamFixture(signedIn)
	const created = Math.floor(Date.now() / 1000) - 3 * 86400
	for (const [length, released] of [
		[2115, true],
		[2116, false],
	] as const) {
		f.lookup.mockResolvedValue({ ...f.session, created, expires_at: created + length, status: 'expired', url: null })
		expect((await f.send(f.cleanup, teamLive)).status, `${length} long`).toBe(released ? 200 : 503)
	}
})

/** Stripe's own client, as the adapter builds it, with a network that never
 * answers. Proves CLOSE_REQUEST bounds a real close: one attempt, given up at
 * 5 s. The client's defaults would wait 80 s and then try again.
 */
it('a close that never answers is given up at 5 s, with no retry, by the real Stripe client', async () => {
	const stripeSdk: {
		new (
			key: string,
			config: { readonly httpClient: object }
		): { checkout: { sessions: { expire: (id: string, params: object, options: object) => Promise<unknown> } } }
		createFetchHttpClient: (
			fetch: (url: string, init: { readonly signal?: AbortSignal }) => Promise<Response>
		) => object
	} = createRequire(adapter)('stripe')
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
	try {
		let attempts = 0
		const never = (_url: string, init: { readonly signal?: AbortSignal }) => {
			attempts += 1
			return new Promise<Response>((_, reject) => {
				init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
			})
		}
		const client = new stripeSdk('sk_test_synthetic', { httpClient: stripeSdk.createFetchHttpClient(never) })
		let outcome = 'waiting'
		// Lets the abort reach the caller without moving the clock. Never waits on
		// the close itself, so a close that isn't given up fails an assertion.
		const answered = (left: number): Promise<void> =>
			outcome !== 'waiting' || left === 0
				? Promise.resolve()
				: new Promise<void>((resolve) => setImmediate(resolve)).then(() => answered(left - 1))
		void client.checkout.sessions
			.expire('cs_test_synthetic', {}, CLOSE_REQUEST)
			.then(() => (outcome = 'answered'), (error: unknown) => (outcome = error instanceof Error && 'type' in error ? String(error.type) : 'other'))
		// The client reads its user agent first; start the clock at the request.
		const asked = (): Promise<void> =>
			attempts > 0 ? Promise.resolve() : new Promise<void>((resolve) => setImmediate(resolve)).then(asked)
		await asked()
		await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT_MS - 1)
		expect(outcome).toBe('waiting')
		await vi.advanceTimersByTimeAsync(1)
		await answered(50)
		expect(outcome).toBe('StripeConnectionError')
		// Long after: still the one attempt.
		await vi.advanceTimersByTimeAsync(60_000)
		expect(attempts).toBe(1)
	} finally {
		vi.useRealTimers()
	}
})
