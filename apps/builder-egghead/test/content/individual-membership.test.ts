import { discountKey, resolveDiscount } from '@egghead/discounts/catalog'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { StripePaymentAdapter } from '@coursebuilder/commerce/stripe-provider'
import { quoteTeam, teamOrderKey } from '@egghead/core/team-offer'
import type { TeamCheckoutRequest } from '@egghead/core/membership-request'
import {
	MEMBERSHIP_ORIGIN,
	PORTAL_LABEL,
	PRO_BANDS,
	membershipCustomerMetadata,
	hostedMembershipCheckout,
	hostedSignupCheckout,
	hostedTeamCheckout,
	signupGuestCustomerMetadata,
	proSeatCents,
	type ProInterval,
} from '@egghead/core/membership-offer'
import {
	BUILDER_HOST,
	MEMBER_PATH,
	SETUP_PATH,
	signMembershipRequest,
	openMembershipReply,
} from '@egghead/core/membership-request'
import { handleMembershipRequest, type Environment } from '../../src/server/membership/requests'
import { decideAccess } from '../../src/server/access-policy'

const key = 'a'.repeat(64)
const operator = 'b'.repeat(64)
const id = '0171fbbe-645d-44b0-b159-eea87485c685'
const userId = 'user_synthetic'
const customerId = 'cus_synthetic'
const organizationId = 'egghead-personal-org:synthetic'
const customer = {
	id: customerId,
	email: 'synthetic@example.invalid',
	livemode: true,
	metadata: membershipCustomerMetadata(userId),
}
const sale = {
	action: 'checkout',
	userId,
	customerId,
	organizationId,
	attempt: id,
	country: 'US',
	priceId: 'egghead-pro-annual',
	stripePriceId: 'price_annual',
}
const customerRequest = { action: 'customer', userId, email: customer.email }
const setupRequest = { action: 'create-membership-portal' }
const portal = { action: 'portal', userId, customerId, subscriptionId: 'sub_synthetic' }
const expire = {
	action: 'expire',
	userId,
	customerId,
	organizationId,
	attempt: id,
	sessionId: 'cs_live_synthetic',
}
const profile = {
	id: 'bpc_dedicated',
	is_default: false,
	active: true,
	livemode: true,
	default_return_url: 'https://egghead-web.vercel.app/profile',
	metadata: { egghead_portal: PORTAL_LABEL },
	features: {
		invoice_history: { enabled: false },
		customer_update: { enabled: false },
		subscription_update: { enabled: false },
		payment_method_update: { enabled: true },
		subscription_cancel: { enabled: true, mode: 'at_period_end', proration_behavior: 'none' },
	},
}
const project = {
	VERCEL_ENV: 'production',
	VERCEL_PROJECT_ID: 'prj_OtARiXifs2peRMefbLqjN0PxguRg',
	STRIPE_SECRET_TOKEN: 'sk_live_synthetic',
}
const live: Environment = {
	...project,
	SUBSCRIPTION_BUILDER_HMAC_KEY: key,
	EGGHEAD_MEMBERSHIP_ADAPTER: '1',
	EGGHEAD_MEMBERSHIP_SALES: '1',
	EGGHEAD_PRO_PRODUCT: 'prod_synthetic',
	EGGHEAD_PRO_MONTHLY_PRICE: 'price_monthly',
	EGGHEAD_PRO_QUARTERLY_PRICE: 'price_quarterly',
	EGGHEAD_PRO_ANNUAL_PRICE: 'price_annual',
	SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: profile.id,
}
const setup = {
	...project,
	SUBSCRIPTION_PORTAL_SETUP_KEY: operator,
	EGGHEAD_MEMBERSHIP_PORTAL_SETUP: '1',
}

function fixture(interval: ProInterval = 'annual') {
	const { stripe } = new StripePaymentAdapter({
		stripeToken: 'sk_test_synthetic',
		stripeWebhookSecret: 'whsec_synthetic',
	})
	const priceId = 'price_' + interval
	const cents = proSeatCents(interval, 1)
	const price = {
		id: priceId,
		active: true,
		livemode: true,
		product: 'prod_synthetic',
		type: 'recurring',
		currency: 'usd',
		tiers_mode: 'volume',
		billing_scheme: 'tiered',
		recurring: {
			interval: interval === 'annual' ? 'year' : 'month',
			interval_count: interval === 'quarterly' ? 3 : 1,
			usage_type: 'licensed',
		},
		unit_amount: null,
		tiers: PRO_BANDS.map((up_to) => {
			const unit_amount = proSeatCents(interval, up_to ?? 100)
			return { up_to, unit_amount, unit_amount_decimal: String(unit_amount), flat_amount: null }
		}),
	}
	const order = hostedMembershipCheckout({
		userId,
		organizationId,
		customerId,
		priceId: 'egghead-pro-' + interval,
		productId: 'egghead-pro',
		stripePriceId: priceId,
		quantity: 1,
		origin: MEMBERSHIP_ORIGIN,
		country: 'US',
		token: id,
		live: true,
	})
	const session = {
		id: expire.sessionId,
		customer: customerId,
		client_reference_id: userId,
		livemode: true,
		status: 'open',
		mode: 'subscription',
		metadata: order.metadata,
		amount_total: cents,
		currency: 'usd',
		url: 'https://checkout.stripe.com/c/pay/synthetic',
		expires_at: 2020000000,
		payment_status: 'unpaid',
		payment_intent: null,
		subscription: null,
		line_items: { has_more: false, data: [{ quantity: 1, price }] },
	}
	const plan = {
		livemode: true,
		id: portal.subscriptionId,
		customer: customerId,
		metadata: order.metadata,
		status: 'active',
	}
	const readCustomer = vi.fn().mockResolvedValue(customer)
	const createCustomer = vi.fn().mockResolvedValue(customer)
	const plans = vi.fn().mockResolvedValue({ data: [], has_more: false })
	const readCoupon = vi.fn()
	Object.assign(stripe.coupons, { retrieve: readCoupon })
	const readPrice = vi.fn().mockResolvedValue(price)
	const readProduct = vi.fn().mockResolvedValue({ id: price.product, active: true, livemode: true, metadata: { site: "egghead.io" } })
	Object.assign(stripe.products, { retrieve: readProduct })
	const open = vi.fn().mockResolvedValue(session)
	const lookup = vi.fn().mockResolvedValue(session)
	const close = vi.fn().mockResolvedValue({ ...session, status: 'expired' })
	const getProfile = vi.fn().mockResolvedValue(profile)
	const createProfile = vi.fn().mockResolvedValue(profile)
	const existing = { id: 'bpc_default', is_default: true, active: true, livemode: true }
	const listProfiles = vi.fn().mockResolvedValue({ has_more: false, data: [existing] })
	const openPortal = vi.fn().mockResolvedValue({
		configuration: profile.id,
		customer: customerId,
		livemode: true,
		url: 'https://billing.stripe.com/p/session/synthetic',
	})
	Object.assign(stripe.customers, { retrieve: readCustomer, create: createCustomer })
	Object.assign(stripe.subscriptions, { list: plans })
	Object.assign(stripe.prices, { retrieve: readPrice })
	Object.assign(stripe.checkout.sessions, { create: open, retrieve: lookup, expire: close })
	Object.assign(stripe.billingPortal.sessions, { create: openPortal })
	Object.assign(stripe.billingPortal.configurations, {
		list: listProfiles,
		create: createProfile,
		retrieve: getProfile,
	})
	const provider = vi.fn(async () => stripe)
	const send = async (input: unknown, env: Environment = live) => {
		const request = signed(input)
		const response = await handleMembershipRequest(request, MEMBER_PATH, provider, env)
		if (!response.ok) return response
		const sealed = await response.json()
		return Response.json(openMembershipReply(sealed, key, request.headers))
	}
	const provision = (env: Environment = setup) =>
		handleMembershipRequest(signed(setupRequest, SETUP_PATH, operator), SETUP_PATH, provider, env)
	return {
		price,
		readPrice,
		readProduct,
		readCoupon,
		session,
		order,
		open,
		lookup,
		close,
		createCustomer,
		readCustomer,
		plans,
		plan,
		provider,
		send,
		provision,
		listProfiles,
		createProfile,
		getProfile,
		existing,
		openPortal,
	}
}
function signed(
	input: unknown,
	path: typeof MEMBER_PATH | typeof SETUP_PATH = MEMBER_PATH,
	secret = key,
	secondsAgo = 0
) {
	const body = JSON.stringify(input)
	const headers = signMembershipRequest(
		path,
		body,
		secret,
		Math.floor(Date.now() / 1000) - secondsAgo,
		id
	)
	return new Request(BUILDER_HOST + path, { method: 'POST', headers, body })
}
beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
	vi.restoreAllMocks()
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

const intentId = '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const guestEmail = 'guest@example.invalid'
const signup = {
	action: 'signup-checkout',
	signupIntentId: intentId,
	attempt: 2,
	email: guestEmail,
	priceId: 'egghead-pro-annual',
	stripePriceId: 'price_annual',
	country: 'US',
}
const signupLive: Environment = { ...live, EGGHEAD_NATIVE_SIGNUP_ENABLED: '1' }
const guest = {
	id: 'cus_guest',
	email: guestEmail,
	livemode: true,
	metadata: signupGuestCustomerMetadata(intentId),
}
function signupFixture() {
	const f = fixture()
	const params = hostedSignupCheckout({
		signupIntentId: intentId,
		productId: 'egghead-pro',
		priceId: 'egghead-pro-annual',
		country: 'US',
		stripePriceId: 'price_annual',
		customerId: guest.id,
		origin: MEMBERSHIP_ORIGIN,
	})
	const session = {
		...f.session,
		id: 'cs_live_guest',
		customer: guest.id,
		client_reference_id: intentId,
		metadata: params.metadata,
	}
	f.createCustomer.mockResolvedValue({ ...guest, balance: 0 })
	f.readCustomer.mockResolvedValue({ ...guest, balance: 0 })
	f.open.mockResolvedValue(session)
	return { ...f, params, signupSession: session }
}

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
		{ subscription: 'sub_created' },
	]) {
		f.lookup.mockResolvedValueOnce({ ...session, ...patch })
		expect((await f.send(request, signupLive)).status).toBe('status' in patch ? 200 : 503)
	}
	expect(f.close).not.toHaveBeenCalled()
	// Another intent's metadata on this intent's session (p3) is still closed.
	f.lookup.mockResolvedValueOnce({
		...session,
		metadata: { ...f.params.metadata, signup_intent_id: other },
	})
	f.close.mockResolvedValueOnce({ ...session, status: 'expired' })
	expect(await (await f.send(request, signupLive)).json()).toEqual({ status: 'expired' })
	expect(f.close).toHaveBeenCalledWith(
		'cs_live_guest',
		{},
		{ idempotencyKey: 'egghead-signup-expire:cs_live_guest' }
	)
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

const apex = 'https://egghead.io'
const apexLive = { ...signupLive, EGGHEAD_MEMBERSHIP_ORIGIN: apex }
const apexProfile = {
	...profile,
	default_return_url: apex + '/profile',
	metadata: { egghead_portal: 'egghead-individual-apex-v1' },
}

it('pins signed-in and guest returns to the configured apex and keeps the portal open through a pause', async () => {
	const f = fixture()
	f.getProfile.mockResolvedValue(apexProfile)
	expect((await f.send({ ...sale, apex: true }, apexLive)).status).toBe(200)
	expect(f.open.mock.calls[0]?.[0]).toMatchObject({
		success_url: apex + '/thanks/subscription?session_id={CHECKOUT_SESSION_ID}',
		cancel_url: apex + '/pricing?checkout=individual&cancelled=1',
	})
	const guestCheckout = signupFixture()
	expect((await guestCheckout.send({ ...signup, apex: true }, apexLive)).status).toBe(200)
	expect(guestCheckout.open.mock.calls[0]?.[0]).toMatchObject({
		success_url: apex + '/signup/thanks?session_id={CHECKOUT_SESSION_ID}',
		cancel_url: apex + '/pricing?checkout=individual&cancelled=1',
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
function teamFixture(signedIn: boolean, interval: ProInterval = 'annual', quantity = 5) {
	const f = fixture(interval)
	const price = { ...f.price, transform_quantity: null }
	const quote = quoteTeam({ interval, quantity }, { country: 'US', mode: 'live', pinnedPrice: price.id })
	if (!quote) throw new Error('Missing test quote')
	const terms = { quote, quantity, orderKey: teamOrderKey(quote) }
	const buyer = signedIn ? customer : guest
	const created = Math.floor(Date.now() / 1000)
	const input: TeamCheckoutRequest = signedIn
		? {
				...terms,
				action: 'team-checkout',
				attempt: id,
				userId,
				organizationId,
				customerId,
				expiresAt: created + 1860,
			}
		: {
				...terms,
				action: 'team-signup-checkout',
				signupIntentId: intentId,
				attempt: 2,
				email: guestEmail,
				expiresAt: created + 1860,
			}
	const params = hostedTeamCheckout(input, buyer.id)
	const amounts = { amount_total: quote.totalCents, amount_subtotal: quote.totalCents, currency: 'usd' }
	const line = { ...amounts, amount_discount: 0, quantity, price }
	const session = {
		...f.session,
		...amounts,
		...params,
		created,
		total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: null },
		line_items: { has_more: false, data: [line] },
	}
	const resume = { ...input, sessionId: session.id }
	const cleanup = {
		...terms,
		sessionId: session.id,
		customerId: buyer.id,
		...(signedIn
			? { action: 'expire-team-checkout', attempt: id, userId, organizationId }
			: { action: 'expire-team-signup-checkout', signupIntentId: intentId }),
	}
	f.readCustomer.mockResolvedValue(buyer)
	f.createCustomer.mockResolvedValue(buyer)
	f.readPrice.mockResolvedValue(price)
	f.open.mockResolvedValue(session)
	f.lookup.mockResolvedValue(session)
	f.close.mockResolvedValue({ ...session, status: 'expired', url: null })
	return { ...f, session, input, resume, cleanup, price, buyer, params, line }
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
		}
		const env = {
			...live,
			EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: '1',
			EGGHEAD_PRO_DISCOUNTS: JSON.stringify([row]),
		}
		const terms = resolveDiscount(row.selection, interval, sale.country, env)
		if (!terms) throw new Error('Missing discount')
		const discount = { selection: row.selection, key: discountKey(terms) }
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
			cancel_url: apex + '/pricing?checkout=individual&cancelled=1',
		})
	}
)

it('binds a signed guest request to both switches, the catalog, coupon and exact card total', async () => {
	const f = signupFixture()
	const row = {
		selection: 'sale', interval: 'annual', coupon: 'synthetic', amount: { percentOff: 20 },
		duration: { kind: 'repeating', months: 15 }, expiresAt: null,
	}
	const env = {
		...signupLive,
		EGGHEAD_DISCOUNTED_CHECKOUT_ENABLED: '1',
		EGGHEAD_PRO_DISCOUNTS: JSON.stringify([row]),
	}
	const terms = resolveDiscount(row.selection, 'annual', signup.country, env)
	if (!terms) throw new Error('Missing discount')
	const discount = { selection: row.selection, key: discountKey(terms) }
	const request = { ...signup, discount, expiresAt: Math.floor(Date.now() / 1000) + 3600 }
	expect((await f.send(request, signupLive)).status).toBe(503)
	expect((await f.send(request, { ...env, EGGHEAD_NATIVE_SIGNUP_ENABLED: undefined })).status).toBe(503)
	expect((await f.send({ ...request, discount: { ...discount, total: 1 } }, env)).status).toBe(400)
	expect(f.provider).not.toHaveBeenCalled()
	expect((await f.send(request, { ...env, EGGHEAD_PRO_DISCOUNTS: '[]' })).status).toBe(503)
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
		amount_subtotal: terms.subtotal, amount_total: terms.total,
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
			cancel_url: origin + '/pricing?checkout=individual&cancelled=1' + suffix,
			metadata: f.order.metadata,
		})
	}
})
