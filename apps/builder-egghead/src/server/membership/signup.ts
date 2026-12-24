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

/** A closed checkout may still take money, so someone should look at it. */
export const SIGNUP_STILL_PAYABLE =
	'[signup] Expired signup checkout may still be payable alert=signup-expired-still-payable'
/** This app's Stripe key lacks read access to Invoices, so no session with a
 * tried card can be closed.
 */
export const SIGNUP_INVOICES_FORBIDDEN =
	'[signup] Stripe key cannot read invoices alert=signup-invoices-forbidden'

type Session = Awaited<ReturnType<Client['checkout']['sessions']['retrieve']>>

const idOf = (value: string | { id: string } | null) =>
	typeof value === 'string' ? value : (value?.id ?? null)

/** The subscription a tried card left on a session, and all its invoices, read
 * fresh. Null if no card was tried.
 */
async function readBilling(stripe: Client, session: Session) {
	const id = idOf(session.subscription)
	if (!id) return null
	const subscription = await stripe.subscriptions.retrieve(id)
	const invoices = await stripe.invoices
		.list({ subscription: id, limit: 100 })
		.catch((error: unknown) => {
			if (error instanceof Error && 'type' in error && error.type === 'StripePermissionError')
				console.error(SIGNUP_INVOICES_FORBIDDEN)
			throw error
		})
	if (
		subscription.id !== id ||
		!subscription.livemode ||
		idOf(subscription.customer) !== idOf(session.customer) ||
		invoices.has_more ||
		invoices.data.length === 0 ||
		invoices.data.some((invoice) => !invoice.livemode || idOf(invoice.subscription) !== id)
	)
		refuse()
	return {
		stripeSubscriptionId: id,
		subscription: subscription.status,
		invoices: invoices.data.map(({ status }) => status),
	}
}

/** What to report for a session that is no longer open. An `expired` one counts
 * only once nothing of it can be paid: its subscription has ended and every
 * invoice is void. Anything else is refused, so this click opens no second
 * checkout. That includes a session Stripe expired itself that left its
 * subscription `incomplete`. This is intended: web reads `expired` itself on
 * the next click, so the buyer is not blocked.
 */
async function finished(stripe: Client, session: Session) {
	if (session.status === 'complete') return { status: session.status }
	if (session.status !== 'expired') refuse()
	const billing = await readBilling(stripe, session)
	if (
		billing &&
		(!['incomplete_expired', 'canceled'].includes(billing.subscription) ||
			billing.invoices.some((status) => status !== 'void'))
	) {
		// The one sign that an old invoice may still be payable.
		console.error(`${SIGNUP_STILL_PAYABLE} ${JSON.stringify(billing)}`)
		refuse()
	}
	return { status: session.status }
}

/** Close a native signup session web can no longer use: a duplicate from a
 * lost race, one for another plan, or one whose intent metadata is wrong
 * (Sol r2 pay p1, p3, p4). Only a live subscription session that names this
 * intent as its client reference and carries the signup mark, and only while
 * it is open and unpaid. A finished session reports its status untouched.
 *
 * A declined card, or a bank prompt still waiting, leaves an `incomplete`
 * subscription on the open session. Stripe's expire ends that subscription and
 * voids its invoice, so it can be closed too. Its invoices are read before the
 * close as well: if they can't be read, nothing is closed.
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
	if (session.status !== 'open') return finished(stripe, session)
	if (session.payment_status !== 'unpaid' || session.payment_intent) refuse()
	const billing = await readBilling(stripe, session)
	// Paid, or closed by another click, since the session was read. The invoices
	// are read last, so a payment can show there first.
	if (
		billing &&
		(billing.subscription !== 'incomplete' || billing.invoices.some((status) => status !== 'open'))
	)
		return finished(stripe, await readAgain(stripe, session.id))
	const closed = await stripe.checkout.sessions
		.expire(session.id, {}, { idempotencyKey: `egghead-signup-expire:${session.id}` })
		.catch(async (error: unknown) => {
			// Sol r4 pay p2: the buyer may pay between the retrieve and the expire,
			// and Stripe then refuses the expire. A finished session reports its
			// status, so web shows already paid; anything else stays an error.
			const again = await readAgain(stripe, session.id)
			if (again.status === 'open') throw error
			return again
		})
	if (closed.id !== session.id || !closed.livemode) refuse()
	return finished(stripe, closed)
}

async function readAgain(stripe: Client, sessionId: string) {
	const session = await stripe.checkout.sessions.retrieve(sessionId)
	if (session.id !== sessionId || !session.livemode) refuse()
	return session
}
