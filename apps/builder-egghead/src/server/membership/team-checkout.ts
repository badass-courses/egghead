import { z } from 'zod'
import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import {
	hostedTeamCheckout,
	type MembershipDestination,
	isMembershipCustomer,
	isSignupGuestCustomer,
} from '@egghead/core/membership-offer'
import type { TeamCheckoutRequest, TeamExpiryRequest } from '@egghead/core/membership-request'
import { matchesTeamVolumePrice } from '@egghead/core/team-offer'
import { MAX_TEAM_CHECKOUT_TTL_SECONDS, matchesTeamTerms, readTeamSession } from '@egghead/core/team-session'
import type { Client, Environment } from './requests'
import { signupCustomer } from './signup'

function refuse(): never {
	throw new Error('Team membership unavailable')
}

const customerSchema = z.object({
	id: z.string().regex(/^cus_[a-zA-Z0-9]+$/),
	email: z.email().regex(/^[\x21-\x7e]+$/),
	livemode: z.literal(true),
	deleted: z.literal(false).optional(),
	metadata: z.record(z.string(), z.string()),
	discount: z.null().optional(),
	discounts: z.array(z.never()).nullish(),
	coupon: z.null().optional(),
	promotion_code: z.null().optional(),
	balance: z.literal(0).optional(),
})

async function teamCustomer(
	stripe: Client,
	input: TeamCheckoutRequest | TeamExpiryRequest,
	id: string
) {
	const parsed = customerSchema.safeParse(await stripe.customers.retrieve(id))
	if (!parsed.success) refuse()
	const { metadata, email } = parsed.data
	if (
		parsed.data.id !== id ||
		isErasureSentinelUser({ email }) ||
		'organizationId' in metadata ||
		'client_id' in metadata ||
		'egghead_discount' in metadata ||
		('userId' in input
			? 'signup' in metadata ||
				'signup_intent_id' in metadata ||
				!isMembershipCustomer(metadata, input.userId)
			: 'userId' in metadata ||
				!isSignupGuestCustomer(metadata, input.signupIntentId) ||
				('email' in input && email !== input.email))
	)
		refuse()
}

async function checkOffer(stripe: Client, input: TeamCheckoutRequest, productId: string) {
	const price = await stripe.prices.retrieve(input.quote.pinnedPrice, { expand: ['tiers'] })
	if (!matchesTeamVolumePrice(price, input.quote, productId)) refuse()
	const product = await stripe.products.retrieve(productId)
	if (
		product.deleted ||
		product.id !== productId ||
		!product.active ||
		!product.livemode ||
		product.metadata['site'] !== input.quote.site ||
		(price.metadata?.['site'] !== undefined && price.metadata['site'] !== input.quote.site)
	)
		refuse()
}

const expand = { expand: ['line_items'] }
async function expire(stripe: Client, input: TeamExpiryRequest, product: string) {
	await teamCustomer(stripe, input, input.customerId)
	const read = async () => {
		const raw = await stripe.checkout.sessions.retrieve(input.sessionId, expand)
		return readTeamSession(raw, input, input.customerId, product) ?? refuse()
	}
	const session = await read()
	if (session.status !== 'open') return { status: session.status }
	// The buyer can finish while expire is in flight. Only a fresh, fully
	// verified terminal session resolves an ambiguous Stripe response.
	const raw = await stripe.checkout.sessions
		.expire(session.id, expand, {
			idempotencyKey: 'egghead-team-expire:' + session.id,
		})
		.catch(() => null)
	const closed =
		raw === null ? await read() : readTeamSession(raw, input, input.customerId, product)
	if (!closed || closed.status === 'open') refuse()
	return { status: closed.status }
}

export async function teamPayment(
	stripe: Client,
	input: TeamCheckoutRequest | TeamExpiryRequest,
	env: Environment,
	destination: MembershipDestination
) {
	const product = env['EGGHEAD_PRO_PRODUCT']
	if (!product || !/^prod_[a-zA-Z0-9]+$/.test(product) || !matchesTeamTerms(input)) refuse()
	if (!('expiresAt' in input)) return expire(stripe, input, product)
	const now = Math.floor(Date.now() / 1000)
	if (input.expiresAt <= now || input.expiresAt > now + MAX_TEAM_CHECKOUT_TTL_SECONDS) refuse()
	await checkOffer(stripe, input, product)

	// A guest resume reads the original session and intent-bound customer.
	// It must never create a second customer or payment.
	const existing = input.sessionId
		? await stripe.checkout.sessions.retrieve(input.sessionId, expand)
		: null
	if (input.sessionId && (!existing || existing.id !== input.sessionId)) refuse()
	const customerId =
		input.action === 'team-checkout'
			? input.customerId
			: existing
				? existing.customer
				: (await signupCustomer(stripe, input)).id
	if (typeof customerId !== 'string' || !/^cus_[a-zA-Z0-9]+$/.test(customerId)) refuse()
	await teamCustomer(stripe, input, customerId)
	const plans = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })
	if (
		plans.has_more ||
		plans.data.some(
			(plan) =>
				!plan.livemode ||
				plan.customer !== customerId ||
				plan.status !== 'incomplete_expired' ||
				plan.metadata['egghead_owner'] !== 'cb' ||
				plan.metadata['site'] !== input.quote.site ||
				plan.metadata['egghead_checkout'] !== 'membership-v1' ||
				('userId' in input
					? plan.metadata['userId'] !== input.userId
					: plan.metadata['signup_intent_id'] !== input.signupIntentId)
		)
	)
		refuse()

	let raw = existing
	if (!raw) {
		const idempotencyKey =
			input.action === 'team-checkout'
				? 'egghead-subscription-checkout:' + input.attempt
				: `egghead-signup-checkout:${input.signupIntentId}:${input.attempt}`
		const created = await stripe.checkout.sessions.create(hostedTeamCheckout(input, customerId, destination.origin), {
			idempotencyKey,
		})
		if (readTeamSession(created, input, customerId, product)?.status !== 'open') refuse()
		raw = await stripe.checkout.sessions.retrieve(created.id, expand)
		if (raw.id !== created.id) refuse()
	}
	const session = readTeamSession(raw, input, customerId, product)
	if (
		!session ||
		session.status !== 'open' ||
		!session.url ||
		session.expires_at <= Math.floor(Date.now() / 1000)
	)
		refuse()
	return {
		id: session.id,
		url: session.url,
		expires_at: session.expires_at,
		livemode: true,
		customerId,
		orderKey: input.orderKey,
	}
}
