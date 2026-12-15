import {
	hostedSignupCheckout,
	isSignupGuestCustomer,
	MEMBERSHIP_ORIGIN,
	NATIVE_SIGNUP_MARK,
	PRO_PRODUCT,
	proSeatCents,
	signupGuestCustomerMetadata,
} from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import type { Client, Environment } from './requests'
import { priceFor, verifyPrice } from './stripe'

type SignupCheckout = Extract<MembershipRequest, { action: 'signup-checkout' }>

function refuse(): never {
	throw new Error('Membership operation unavailable')
}

/** Only a session this intent opened may be expired, and only while unpaid. */
async function retirePrior(stripe: Client, input: SignupCheckout, sessionId: string) {
	const session = await stripe.checkout.sessions.retrieve(sessionId)
	const tags = session.metadata
	if (
		session.id !== sessionId ||
		!session.livemode ||
		session.mode !== 'subscription' ||
		session.client_reference_id !== input.signupIntentId ||
		tags?.['signup'] !== NATIVE_SIGNUP_MARK ||
		tags['signup_intent_id'] !== input.signupIntentId ||
		tags['userId']
	)
		refuse()
	if (session.status === 'complete') return 'paid'
	if (session.status === 'expired') return 'retired'
	if (
		session.status !== 'open' ||
		session.payment_status !== 'unpaid' ||
		session.payment_intent ||
		session.subscription
	)
		refuse()
	const closed = await stripe.checkout.sessions.expire(
		sessionId,
		{},
		{ idempotencyKey: `egghead-signup-expire:${input.signupIntentId}:${input.attempt}` }
	)
	if (closed.id !== sessionId || closed.status !== 'expired' || !closed.livemode) refuse()
	return 'retired'
}

/** This intent's own guest customer, created once. A customer carrying any
 * other owner, user or intent is never reused.
 */
async function guestCustomer(stripe: Client, input: SignupCheckout) {
	const page = await stripe.customers.list({ email: input.email, limit: 25 })
	if (page.has_more) refuse()
	const own = page.data.find(
		(customer) => customer.livemode && isSignupGuestCustomer(customer.metadata, input.signupIntentId)
	)
	const customer =
		own ??
		(await stripe.customers.create(
			{ email: input.email, metadata: signupGuestCustomerMetadata(input.signupIntentId) },
			{ idempotencyKey: `egghead-signup-customer:${input.signupIntentId}` }
		))
	if (
		!customer.livemode ||
		customer.email !== input.email ||
		isErasureSentinelUser({ email: input.email }) ||
		!isSignupGuestCustomer(customer.metadata, input.signupIntentId)
	)
		refuse()
	const subscriptions = await stripe.subscriptions.list({
		customer: customer.id,
		status: 'all',
		limit: 100,
	})
	// A guest customer that already holds a plan is support's, not a new sale.
	if (subscriptions.has_more || subscriptions.data.some((row) => row.status !== 'incomplete_expired'))
		refuse()
	return customer.id
}

/** Open one hosted session for a native signup intent. The same price checks
 * as the signed-in pilot; no user, organization or database is involved.
 */
export async function runSignupCheckout(
	stripe: Client,
	input: SignupCheckout,
	env: Environment
) {
	const { price, interval } = priceFor(input.priceId, env)
	if (price !== input.stripePriceId) refuse()
	await verifyPrice(stripe, price, interval, env)
	if (input.priorSessionId && (await retirePrior(stripe, input, input.priorSessionId)) === 'paid')
		return { status: 'paid' as const }
	const customerId = await guestCustomer(stripe, input)
	const session = await stripe.checkout.sessions.create(
		hostedSignupCheckout({
			signupIntentId: input.signupIntentId,
			productId: PRO_PRODUCT,
			priceId: input.priceId,
			country: input.country,
			stripePriceId: price,
			customerId,
			origin: MEMBERSHIP_ORIGIN,
		}),
		{ idempotencyKey: `egghead-signup-checkout:${input.signupIntentId}:${input.attempt}` }
	)
	if (
		!session.livemode ||
		session.status !== 'open' ||
		session.mode !== 'subscription' ||
		session.customer !== customerId ||
		session.client_reference_id !== input.signupIntentId ||
		session.metadata?.['signup_intent_id'] !== input.signupIntentId ||
		session.amount_total !== proSeatCents(interval, 1) ||
		session.currency !== 'usd' ||
		!session.url ||
		new URL(session.url).origin !== 'https://checkout.stripe.com'
	)
		refuse()
	return {
		status: 'opened' as const,
		id: session.id,
		url: session.url,
		expires_at: session.expires_at,
		livemode: true,
	}
}
