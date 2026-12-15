import {
	hostedSignupCheckout,
	isSignupGuestCustomer,
	MEMBERSHIP_ORIGIN,
	PRO_PRODUCT,
	proSeatCents,
	signupGuestCustomerMetadata,
} from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import type { Client, Environment } from './requests'
import { priceFor, verifyPrice } from './stripe'

type SignupCheckout = Extract<MembershipRequest, { action: 'signup-checkout' }>

function refuse(): never {
	throw new Error('Membership operation unavailable')
}

/** Open one hosted session for a native signup intent: always a new guest
 * customer (never a search or reuse), the same price checks as the signed-in
 * pilot, and no user, organization or database. A retry of the same intent and
 * attempt returns the same customer and session through Stripe idempotency.
 */
export async function runSignupCheckout(
	stripe: Client,
	input: SignupCheckout,
	env: Environment
) {
	const { price, interval } = priceFor(input.priceId, env)
	if (price !== input.stripePriceId) refuse()
	await verifyPrice(stripe, price, interval, env)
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
	const session = await stripe.checkout.sessions.create(
		hostedSignupCheckout({
			signupIntentId: input.signupIntentId,
			productId: PRO_PRODUCT,
			priceId: input.priceId,
			country: input.country,
			stripePriceId: price,
			customerId: customer.id,
			origin: MEMBERSHIP_ORIGIN,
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
		session.amount_total !== proSeatCents(interval, 1) ||
		session.currency !== 'usd' ||
		!session.url ||
		new URL(session.url).origin !== 'https://checkout.stripe.com'
	)
		refuse()
	return { id: session.id, url: session.url, expires_at: session.expires_at, livemode: true }
}
