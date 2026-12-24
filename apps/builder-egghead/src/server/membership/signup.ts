import { verifyDiscount } from '@egghead/discounts/catalog'
import { matchesDiscountSession, verifyStripeCoupon } from '@egghead/discounts/stripe'
import {
	checkSignupCustomer,
	hostedSignupCheckout,
	isSignupGuestCustomer,
	type MembershipDestination,
	NATIVE_SIGNUP_MARK,
	PRO_PRODUCT,
	proSeatCents,
	signupGuestCustomerMetadata,
} from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import type { Client, Environment } from './requests'
import { priceFor, verifyPrice } from './stripe'

type SignupCheckout = Extract<MembershipRequest, { action: 'signup-checkout' }>
type SignupExpire = Extract<MembershipRequest, { action: 'signup-expire' }>

function refuse(): never {
	throw new Error('Membership operation unavailable')
}

export async function signupCustomer(
	stripe: Client,
	input: Pick<SignupCheckout, 'email' | 'signupIntentId' | 'attempt'>
) {
	const customer = await stripe.customers.create(
		{ email: input.email, metadata: signupGuestCustomerMetadata(input.signupIntentId) },
		{ idempotencyKey: `egghead-signup-customer:${input.signupIntentId}:${input.attempt}` }
	)
	if (
		!customer.livemode ||
		customer.email !== input.email ||
		!isSignupGuestCustomer(customer.metadata, input.signupIntentId)
	)
		refuse()
	return customer
}

/** Open one hosted session for a native signup intent: always a new guest
 * customer (never a search or reuse), the same price checks as the signed-in
 * pilot, and no user, organization or database. A retry of the same intent and
 * attempt returns the same customer and session through Stripe idempotency.
 */
export async function runSignupCheckout(
	stripe: Client,
	input: SignupCheckout,
	env: Environment,
	destination: MembershipDestination
) {
	const { price, interval } = priceFor(input.priceId, env)
	if (price !== input.stripePriceId) refuse()
	await verifyPrice(stripe, price, interval, env)
	const terms = input.discount
		? verifyDiscount(input.discount, interval, input.country, env)
		: null
	if (terms) {
		const coupon = await stripe.coupons.retrieve(terms.coupon, { expand: ['applies_to'] })
		verifyStripeCoupon(coupon, terms, true, env['EGGHEAD_PRO_PRODUCT'] ?? '')
	}
	const customer = await signupCustomer(stripe, input)
	const refusal = checkSignupCustomer(await stripe.customers.retrieve(customer.id), {
		id: customer.id,
		email: input.email,
		intentId: input.signupIntentId,
		live: true,
	})
	if (refusal) return refusal
	const session = await stripe.checkout.sessions.create(
		hostedSignupCheckout({
			// Web reserves an expiry before every create. A request without one comes
			// from a web release before that and must stay byte-identical on replay:
			// only a discounted one was stamped with its attempt.
			...(terms || input.expiresAt !== undefined ? { attempt: input.attempt, expiresAt: input.expiresAt } : {}),
			...(terms ? { discount: { coupon: terms.coupon, snapshot: JSON.stringify(terms) } } : {}),
			signupIntentId: input.signupIntentId,
			productId: PRO_PRODUCT,
			priceId: input.priceId,
			country: input.country,
			stripePriceId: price,
			customerId: customer.id,
			origin: destination.origin,
		}),
		{ idempotencyKey: `egghead-signup-checkout:${input.signupIntentId}:${input.attempt}` }
	)
	if (
		!session.livemode ||
		session.status !== 'open' ||
		session.mode !== 'subscription' ||
		session.customer !== customer.id ||
		session.client_reference_id !== input.signupIntentId ||
		session.metadata?.['signup_intent_id'] !== input.signupIntentId ||
		(input.expiresAt !== undefined && session.expires_at !== input.expiresAt) ||
		(terms ? !matchesDiscountSession(session, terms) : session.amount_total !== proSeatCents(interval, 1)) ||
		session.currency !== 'usd' ||
		!session.url ||
		new URL(session.url).origin !== 'https://checkout.stripe.com'
	)
		refuse()
	return { id: session.id, url: session.url, expires_at: session.expires_at, livemode: true }
}

/** Close a native signup session web can no longer use: a duplicate from a
 * lost race, one for another plan, or one whose intent metadata is wrong
 * (Sol r2 pay p1, p3, p4). Only a live subscription session that names this
 * intent as its client reference and carries the signup mark, and only while
 * it is open and unpaid. A finished session reports its status untouched.
 */
export async function runSignupExpire(stripe: Client, input: SignupExpire) {
	const session = await stripe.checkout.sessions.retrieve(input.sessionId)
	if (
		session.id !== input.sessionId ||
		!session.livemode ||
		session.mode !== 'subscription' ||
		session.client_reference_id !== input.signupIntentId ||
		session.metadata?.['signup'] !== NATIVE_SIGNUP_MARK ||
		session.metadata['bulk'] === 'true' ||
		'egghead_team' in session.metadata ||
		'orderKey' in session.metadata
	)
		refuse()
	if (session.status === 'complete' || session.status === 'expired')
		return { status: session.status }
	if (
		session.status !== 'open' ||
		session.payment_status !== 'unpaid' ||
		session.payment_intent ||
		session.subscription
	)
		refuse()
	const closed = await stripe.checkout.sessions
		.expire(session.id, {}, { idempotencyKey: `egghead-signup-expire:${session.id}` })
		.catch((error: unknown) => settledAfterExpireError(stripe, session.id, error))
	if (closed.id !== session.id || !closed.livemode) refuse()
	if (closed.status === 'complete') return { status: closed.status }
	if (closed.status !== 'expired') refuse()
	return { status: closed.status }
}

/** Sol r4 pay p2: the buyer may pay between the retrieve and the expire, and
 * Stripe then refuses the expire. Read the session again: a finished session
 * reports its status, so web shows already paid; anything else stays an error.
 */
async function settledAfterExpireError(stripe: Client, sessionId: string, error: unknown) {
	const session = await stripe.checkout.sessions.retrieve(sessionId)
	if (
		session.id === sessionId &&
		session.livemode &&
		(session.status === 'complete' || session.status === 'expired')
	)
		return session
	throw error
}
