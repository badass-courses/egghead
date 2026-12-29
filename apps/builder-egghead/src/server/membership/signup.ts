import { verifyPaymentDiscount } from '@egghead/discounts/catalog'
import { matchesDiscountSession, verifyStripeCoupon } from '@egghead/discounts/stripe'
import { contentReturnPath } from '@egghead/core/content-return'
import { canCloseSession } from '@egghead/core/session-billing'
import {
	checkSignupCustomer,
	hostedSignupCheckout,
	isSignupGuestCustomer,
	type MembershipDestination,
	NATIVE_SIGNUP_MARK,
	PRO_PRODUCT,
	type ProInterval,
	proSeatCents,
	signupGuestCustomerMetadata,
} from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import { openCheckout, type WayBack } from './open-checkout'
import type { Client, Environment } from './requests'
import {
	assertSettled,
	assertTimeToClose,
	CLOSE_REQUEST,
	closeWithinLimit,
	readAfterFailedClose,
	readBilling,
} from './session-billing'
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

/** The way back of the page this attempt already has. The buyer can come from another
 * lesson the second time, and web keeps no record of the first one: it is only in the
 * page's own address. The customer is made under this attempt's key, so its one page is
 * the one the attempt made: an earlier attempt's is on another customer. Anything
 * unclear is null, and no page is handed out.
 */
async function firstWayBack(
	stripe: Client,
	customer: string,
	input: SignupCheckout,
	interval: ProInterval
): Promise<WayBack | null> {
	const pages = await stripe.checkout.sessions.list({ customer, limit: 10 })
	const [page, ...others] = pages.data
	if (
		!page?.cancel_url ||
		others.length > 0 ||
		pages.has_more ||
		!page.livemode ||
		page.client_reference_id !== input.signupIntentId ||
		page.metadata?.['signup_intent_id'] !== input.signupIntentId
	)
		return null
	const query = new URL(page.cancel_url).searchParams
	const coupon = query.get('coupon')
	return {
		...(query.get('plan') === interval ? { plan: interval } : {}),
		chosen: coupon !== null ? 'coupon:' + coupon : query.has('ppp') ? 'ppp' : undefined,
		returnTo: contentReturnPath(query.get('returnTo')) ?? undefined,
	}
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
		? verifyPaymentDiscount(input.discount, interval, input.country, env)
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
	const open = (back: WayBack) =>
		stripe.checkout.sessions.create(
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
				...back,
			}),
			{ idempotencyKey: `egghead-signup-checkout:${input.signupIntentId}:${input.attempt}` }
		)
	const session = await openCheckout(
		interval,
		terms?.selection,
		(back) => open({ returnTo: input.returnTo, ...back }),
		() => firstWayBack(stripe, customer.id, input, interval)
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

type Session = Awaited<ReturnType<Client['checkout']['sessions']['retrieve']>>

/** What to report for a session that is no longer open. An expired one must
 * have nothing left to pay. Refusing it doesn't block the buyer: web reads
 * `expired` itself on the next click. `justClosed`: see assertSettled.
 */
async function finished(stripe: Client, session: Session, justClosed: boolean) {
	if (session.status === 'complete') return { status: session.status }
	if (session.status !== 'expired') refuse()
	await assertSettled(stripe, session, 'signup', justClosed)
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
	const started = performance.now()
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
	if (session.status !== 'open') return finished(stripe, session, false)
	if (session.payment_status !== 'unpaid' || session.payment_intent) refuse()
	// Paid, or closed by another click, since the session was read.
	if (!canCloseSession(await readBilling(stripe, session, 'signup')))
		return finished(stripe, await readAgain(stripe, session.id), true)
	// No idempotency key: Stripe replays a stored failure, even a 500, for a key
	// for 24 hours. A repeated close is refused by Stripe and read again below.
	assertTimeToClose(started)
	const closed = await closeWithinLimit(stripe.checkout.sessions.expire(session.id, {}, CLOSE_REQUEST)).catch(async (error: unknown) => {
			// Sol r4 pay p2: the buyer may pay between the retrieve and the expire,
			// and Stripe then refuses the expire. A finished session reports its
			// status, so web shows already paid; anything else stays an error.
			const again = await readAfterFailedClose(readAgain(stripe, session.id), 'signup', session.id, error)
			if (again.status === 'open') throw error
			return again
		})
	if (closed.id !== session.id || !closed.livemode) refuse()
	return finished(stripe, closed, true)
}

async function readAgain(stripe: Client, sessionId: string) {
	const session = await stripe.checkout.sessions.retrieve(sessionId)
	if (session.id !== sessionId || !session.livemode) refuse()
	return session
}
