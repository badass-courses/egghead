import { vi } from 'vitest'
import { StripePaymentAdapter } from '@coursebuilder/commerce/stripe-provider'
import { CHECKOUT_SESSION_SECONDS } from '@egghead/core/checkout-session'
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

export const key = 'a'.repeat(64)
export const operator = 'b'.repeat(64)
export const id = '0171fbbe-645d-44b0-b159-eea87485c685'
export const userId = 'user_synthetic'
export const customerId = 'cus_synthetic'
export const organizationId = 'egghead-personal-org:synthetic'
export const customer = {
	id: customerId,
	email: 'synthetic@example.invalid',
	livemode: true,
	metadata: membershipCustomerMetadata(userId),
}
export const sale = {
	action: 'checkout',
	userId,
	customerId,
	organizationId,
	attempt: id,
	country: 'US',
	priceId: 'egghead-pro-annual',
	stripePriceId: 'price_annual',
}
export const customerRequest = { action: 'customer', userId, email: customer.email }
export const setupRequest = { action: 'create-membership-portal' }
export const portal = { action: 'portal', userId, customerId, subscriptionId: 'sub_synthetic' }
export const expire = {
	action: 'expire',
	userId,
	customerId,
	organizationId,
	attempt: id,
	sessionId: 'cs_live_synthetic',
}
export const profile = {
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
/** The past_due cancel profile: cancels immediately, asks nothing, offers nothing else. */
export const cancelProfile = {
	...profile,
	id: 'bpc_cancel',
	metadata: { egghead_portal: 'egghead-individual-cancel-v1' },
	features: {
		...profile.features,
		payment_method_update: { enabled: false },
		subscription_cancel: {
			enabled: true,
			mode: 'immediately',
			proration_behavior: 'none',
			cancellation_reason: { enabled: false, options: ['too_expensive'] },
		},
	},
}
export const project = {
	VERCEL_ENV: 'production',
	VERCEL_PROJECT_ID: 'prj_OtARiXifs2peRMefbLqjN0PxguRg',
	STRIPE_SECRET_TOKEN: 'sk_live_synthetic',
}
export const live: Environment = {
	...project,
	SUBSCRIPTION_BUILDER_HMAC_KEY: key,
	EGGHEAD_MEMBERSHIP_ADAPTER: '1',
	EGGHEAD_MEMBERSHIP_SALES: '1',
	EGGHEAD_PRO_PRODUCT: 'prod_synthetic',
	EGGHEAD_PRO_MONTHLY_PRICE: 'price_monthly',
	EGGHEAD_PRO_QUARTERLY_PRICE: 'price_quarterly',
	EGGHEAD_PRO_ANNUAL_PRICE: 'price_annual',
	SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION: profile.id,
	SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION: cancelProfile.id,
}
export const setup = {
	...project,
	SUBSCRIPTION_PORTAL_SETUP_KEY: operator,
	EGGHEAD_MEMBERSHIP_PORTAL_SETUP: '1',
}

export function fixture(interval: ProInterval = 'annual') {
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
		plan: interval,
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
	const readProduct = vi
		.fn()
		.mockResolvedValue({
			id: price.product,
			active: true,
			livemode: true,
			metadata: { site: 'egghead.io' },
		})
	Object.assign(stripe.products, { retrieve: readProduct })
	const open = vi.fn().mockResolvedValue(session)
	const lookup = vi.fn().mockResolvedValue(session)
	const close = vi.fn().mockResolvedValue({ ...session, status: 'expired' })
	const getProfile = vi.fn(async (id: string): Promise<object> =>
		id === cancelProfile.id ? cancelProfile : profile
	)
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
	const readPlan = vi.fn()
	const invoices = vi.fn()
	Object.assign(stripe.subscriptions, { list: plans, retrieve: readPlan })
	Object.assign(stripe.invoices, { list: invoices })
	Object.assign(stripe.prices, { retrieve: readPrice })
	const pages = vi.fn().mockResolvedValue({ data: [], has_more: false })
	Object.assign(stripe.checkout.sessions, { create: open, retrieve: lookup, expire: close, list: pages })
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
		readPlan,
		invoices,
		provider,
		send,
		provision,
		listProfiles,
		createProfile,
		getProfile,
		existing,
		pages,
		openPortal,
	}
}
export function signed(
	input: unknown,
	path: typeof MEMBER_PATH | typeof SETUP_PATH = MEMBER_PATH,
	secret = key,
	secondsAgo = 0,
) {
	const body = JSON.stringify(input)
	const headers = signMembershipRequest(
		path,
		body,
		secret,
		Math.floor(Date.now() / 1000) - secondsAgo,
		id,
	)
	return new Request(BUILDER_HOST + path, { method: 'POST', headers, body })
}
export const intentId = '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
export const guestEmail = 'guest@example.invalid'
export const signup = {
	action: 'signup-checkout',
	signupIntentId: intentId,
	attempt: 2,
	email: guestEmail,
	priceId: 'egghead-pro-annual',
	stripePriceId: 'price_annual',
	country: 'US',
}
export const signupLive: Environment = { ...live, EGGHEAD_NATIVE_SIGNUP_ENABLED: '1' }
export const guest = {
	id: 'cus_guest',
	email: guestEmail,
	livemode: true,
	metadata: signupGuestCustomerMetadata(intentId),
}
export function signupFixture(interval: ProInterval = 'annual') {
	const f = fixture(interval)
	const params = hostedSignupCheckout({
		signupIntentId: intentId,
		productId: 'egghead-pro',
		priceId: 'egghead-pro-' + interval,
		country: 'US',
		stripePriceId: 'price_' + interval,
		customerId: guest.id,
		origin: MEMBERSHIP_ORIGIN,
		plan: interval,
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

export const apex = 'https://egghead.io'
export const apexLive = { ...signupLive, EGGHEAD_MEMBERSHIP_ORIGIN: apex }
export const apexProfile = {
	...profile,
	default_return_url: apex + '/profile',
	metadata: { egghead_portal: 'egghead-individual-apex-v1' },
	features: { ...profile.features, invoice_history: { enabled: true } },
}
export const apexCancelProfile = {
	...cancelProfile,
	default_return_url: apex + '/profile',
	metadata: { egghead_portal: 'egghead-individual-apex-cancel-v1' },
}

export function teamFixture(signedIn: boolean, interval: ProInterval = 'annual', quantity = 5) {
	const f = fixture(interval)
	const price = { ...f.price, transform_quantity: null }
	const quote = quoteTeam(
		{ interval, quantity },
		{ country: 'US', mode: 'live', pinnedPrice: price.id },
	)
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
				expiresAt: created + CHECKOUT_SESSION_SECONDS,
			}
		: {
				...terms,
				action: 'team-signup-checkout',
				signupIntentId: intentId,
				attempt: 2,
				email: guestEmail,
				expiresAt: created + CHECKOUT_SESSION_SECONDS,
			}
	const params = hostedTeamCheckout(input, buyer.id)
	const amounts = {
		amount_total: quote.totalCents,
		amount_subtotal: quote.totalCents,
		currency: 'usd',
	}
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
