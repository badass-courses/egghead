import { createHash } from 'node:crypto'
import { verifyDiscount } from '@egghead/discounts/catalog'
import { verifyStripeCoupon, matchesDiscountSession } from '@egghead/discounts/stripe'
import {
	hostedMembershipCheckout,
	LAPSED_RETURNER_MARK,
	isMembershipCustomer,
	membershipCustomerMetadata,
	type MembershipDestination,
	PRO_PRODUCT,
	matchesProTiers,
	proInterval,
	proSeatCents,
	type ProInterval,
} from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import type { Client, Environment } from './requests'
import { teamPayment } from './team-checkout'
import { adoptedPortal } from './adopted-portal'
import { railsPortal } from './rails-portal'
import { guestPortal } from './guest-portal'
import { checkProfile, openPortalSession, paymentFailed, profileFor, type ChooseProfile, type PortalFlow } from './portal'
import { runSignupCheckout, runSignupExpire } from './signup'
import { canCloseSession } from '@egghead/core/session-billing'
import {
	assertSettled,
	assertTimeToClose,
	CLOSE_REQUEST,
	closeWithinLimit,
	readAfterFailedClose,
	readBilling,
} from './session-billing'

function refuse(): never {
	throw new Error('Membership operation unavailable')
}
function hash(value: string) {
	return createHash('sha256').update(value).digest('hex')
}
export function priceFor(id: string, env: Environment) {
	const interval = (['annual', 'quarterly', 'monthly'] as const).find(
		(term) => id === PRO_PRODUCT + '-' + term
	)
	if (!interval) refuse()
	const price = env['EGGHEAD_PRO_' + interval.toUpperCase() + '_PRICE']
	if (!price || !/^price_[a-zA-Z0-9]+$/.test(price)) refuse()
	return { interval, price }
}
/** A CourseBuilder membership order this user placed: individual, or (`team`)
 * a native team order. */
function sameOrder(tags: Record<string, string> | null, userId: string, team = false) {
	return Boolean(
		tags &&
			tags['site'] === 'egghead.io' &&
			tags['egghead_checkout'] === 'membership-v1' &&
			tags['egghead_owner'] === 'cb' &&
			!tags['client_id'] &&
			tags['userId'] === userId &&
			tags['organizationId'] &&
			tags['bulk'] === (team ? 'true' : 'false') &&
			// Only a team order carries the team tag.
			tags['egghead_team'] === (team ? 'team-volume-v1' : undefined) &&
			tags['productId'] === PRO_PRODUCT &&
			tags['priceId'] &&
			tags['egghead_checkout_id']
	)
}
/** The pinned profile for one flow; never Stripe's account default. */
async function profile(
	stripe: Client,
	env: Environment,
	destination: MembershipDestination,
	flow?: PortalFlow
) {
	const id =
		env[flow === 'cancel' ? 'SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION' : 'SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION']
	if (!id || !/^bpc_[a-zA-Z0-9]+$/.test(id)) refuse()
	return checkProfile(await stripe.billingPortal.configurations.retrieve(id), id, destination, flow)
}
/** The pinned profile, and the past-due one for a plan that needs it. */
async function profiles(
	stripe: Client,
	env: Environment,
	destination: MembershipDestination,
	flow: PortalFlow
): Promise<ChooseProfile> {
	const pinned = await profile(stripe, env, destination, flow)
	return (plan) =>
		profileFor(stripe, env['SUBSCRIPTION_STRIPE_PAST_DUE_PORTAL_CONFIGURATION'], destination, pinned, plan)
}
export async function verifyPrice(
	stripe: Client,
	priceId: string,
	interval: ProInterval,
	env: Environment
) {
	const row = await stripe.prices.retrieve(priceId, { expand: ['tiers'] })
	if (
		!row.active ||
		!row.livemode ||
		row.id !== priceId ||
		row.type !== 'recurring' ||
		!row.recurring ||
		!env['EGGHEAD_PRO_PRODUCT'] ||
		row.product !== env['EGGHEAD_PRO_PRODUCT'] ||
		row.currency !== 'usd' ||
		row.billing_scheme !== 'tiered' ||
		row.tiers_mode !== 'volume' ||
		row.transform_quantity ||
		row.recurring.usage_type !== 'licensed' ||
		row.recurring.trial_period_days ||
		proInterval(row.recurring.interval, row.recurring.interval_count) !== interval ||
		row.unit_amount != null ||
		!matchesProTiers(interval, row.tiers)
	)
		refuse()
}
type WithCustomer = Extract<MembershipRequest, { userId: string; customerId: string }>
async function authorizedCustomer(stripe: Client, input: WithCustomer) {
	const customer = await stripe.customers.retrieve(input.customerId)
	if (
		customer.deleted ||
		!customer.livemode ||
		customer.id !== input.customerId ||
		!customer.email ||
		isErasureSentinelUser({ email: customer.email }) ||
		!isMembershipCustomer(customer.metadata, input.userId)
	)
		refuse()
}
type Expire = Extract<MembershipRequest, { action: 'expire' }>
type Session = Awaited<ReturnType<Client['checkout']['sessions']['retrieve']>>

/** This user's own individual session for this attempt, or a refusal. */
function verifyExpire(session: Session, input: Expire, env: Environment) {
	const tags = session.metadata
	const lines = session.line_items
	if (
		session.id !== input.sessionId ||
		session.customer !== input.customerId ||
		!session.livemode ||
		session.mode !== 'subscription' ||
		session.client_reference_id !== input.userId ||
		!tags ||
		!sameOrder(tags, input.userId) ||
		tags['organizationId'] !== input.organizationId ||
		tags['egghead_checkout_id'] !== input.attempt ||
		!lines ||
		lines.has_more ||
		lines.data.length !== 1 ||
		lines.data[0]?.quantity !== 1 ||
		lines.data[0].price?.id !== priceFor(tags['priceId'] ?? '', env).price
	)
		refuse()
	return session
}

/** Close one of this user's individual sessions, under the same rules as a
 * signup or team one (runSignupExpire). A declined card, or a bank prompt still
 * waiting, leaves an `incomplete` subscription on the open session, which
 * Stripe ends with it. An expired session counts only once nothing of it can be
 * paid (assertSettled). A finished session reports its status untouched.
 */
async function expire(stripe: Client, input: Expire, env: Environment) {
	const started = performance.now()
	const read = async () =>
		verifyExpire(
			await stripe.checkout.sessions.retrieve(input.sessionId, { expand: ['line_items'] }),
			input,
			env
		)
	// `justClosed`: see assertSettled.
	const finished = async (session: Session, justClosed: boolean) => {
		if (session.status === 'complete') return { status: session.status }
		if (session.status !== 'expired') refuse()
		await assertSettled(stripe, session, 'individual', justClosed)
		return { status: session.status }
	}
	const session = await read()
	if (session.status !== 'open') return finished(session, false)
	if (session.payment_status !== 'unpaid' || session.payment_intent) refuse()
	// Paid, or closed by another click, since the session was read.
	if (!canCloseSession(await readBilling(stripe, session, 'individual')))
		return finished(await read(), true)
	// No idempotency key: Stripe replays a stored failure, even a 500, for a key
	// for 24 hours, which would hold this buyer behind one bad answer. A repeated
	// close is refused by Stripe and read again below.
	assertTimeToClose(started)
	const closed = await closeWithinLimit(stripe.checkout.sessions.expire(session.id, {}, CLOSE_REQUEST)).catch(async (error: unknown) => {
			// The buyer may pay between the read and the expire, and Stripe then
			// refuses it. A finished session reports its status; anything else
			// stays an error.
			const again = await readAfterFailedClose(read(), 'individual', session.id, error)
			if (again.status === 'open') throw error
			return again
		})
	if (closed.id !== session.id || !closed.livemode) refuse()
	return finished(closed, true)
}

/** No arbitrary Stripe methods, parameters, redirects, quantities or updates.
 * Recheck the account and the configured price even for an authenticated caller.
 */
export async function runPayment(
	stripe: Client,
	input: MembershipRequest,
	requestId: string,
	env: Environment,
	destination: MembershipDestination
) {
	if (
		input.action === 'team-checkout' || input.action === 'team-signup-checkout' ||
		input.action === 'expire-team-checkout' || input.action === 'expire-team-signup-checkout'
	) {
		// Cleanup verifies the original quote against the session's Stripe line.
		if ('expiresAt' in input) {
			const { price } = priceFor(input.quote.localPrice, env)
			if (price !== input.quote.pinnedPrice) refuse()
			await profile(stripe, env, destination)
		}
		return teamPayment(stripe, input, env, destination)
	}
	if (input.action === 'signup-checkout') return runSignupCheckout(stripe, input, env, destination)
	if (input.action === 'signup-expire') return runSignupExpire(stripe, input)
	// An adopted Rails team's customer carries no CB membership tag: its own checks.
	if (input.action === 'adopted-portal')
		return adoptedPortal(stripe, input, requestId, await profiles(stripe, env, destination, input.flow), destination)
	// Rails still bills this customer, so it carries no CB tag either.
	if (input.action === 'rails-portal')
		return railsPortal(stripe, input, requestId, await profiles(stripe, env, destination, input.flow), destination)
	// A signed-out buyer's customer carries the signup intent, not a user id.
	if (input.action === 'guest-portal')
		return guestPortal(stripe, input, requestId, await profiles(stripe, env, destination, input.flow), destination)
	if (input.action === 'customer') {
		const customer = await stripe.customers.create(
			{ email: input.email, metadata: membershipCustomerMetadata(input.userId) },
			{
				idempotencyKey: 'egghead-pro-customer-' + hash(input.userId),
			}
		)
		if (
			!customer.livemode ||
			customer.email !== input.email ||
			!isMembershipCustomer(customer.metadata, input.userId)
		)
			refuse()
		return { id: customer.id }
	}
	await authorizedCustomer(stripe, input)
	if (input.action === 'expire') return expire(stripe, input, env)
	const subscriptions = await stripe.subscriptions.list({
		customer: input.customerId,
		status: 'all',
		limit: 100,
	})
	if (subscriptions.has_more) refuse()
	const choose = await profiles(stripe, env, destination, input.action === 'portal' ? input.flow : undefined)
	for (const row of subscriptions.data) {
		if (!row.livemode || row.customer !== input.customerId) refuse()
		if (input.action === 'portal' && row.id === input.subscriptionId) {
			// The plan being managed: this user's own individual or native team
			// order, checked before any skip, and never an attempt that expired.
			if (
				row.status === 'incomplete_expired' ||
				(!sameOrder(row.metadata, input.userId) && !sameOrder(row.metadata, input.userId, true))
			)
				refuse()
			continue
		}
		// An expired incomplete attempt never became a plan, whatever order
		// made it: a declined team card or signup leaves one on this customer.
		if (row.status === 'incomplete_expired') continue
		// A previous subscription is outside the new-buyer pilot, even if
		// it has ended. Only the portal tolerates this user's own ended plan,
		// individual or native team.
		if (
			input.action !== 'portal' ||
			row.status !== 'canceled' ||
			(!sameOrder(row.metadata, input.userId) && !sameOrder(row.metadata, input.userId, true))
		)
			refuse()
	}
	if (input.action === 'portal') {
		const plan = subscriptions.data.find((row) => row.id === input.subscriptionId)
		if (!plan) refuse()
		if (input.flow === 'cancel' && !paymentFailed(plan)) refuse()
		return openPortalSession(stripe, input, await choose(plan), destination, 'egghead-pro-portal-' + requestId)
	}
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
	const params = hostedMembershipCheckout({
		returnTo: input.returnTo,
		...(terms ? { discount: { coupon: terms.coupon, snapshot: JSON.stringify(terms) } } : {}),
		userId: input.userId,
		organizationId: input.organizationId,
		customerId: input.customerId,
		country: input.country,
		token: input.attempt,
		productId: PRO_PRODUCT,
		priceId: input.priceId,
		stripePriceId: price,
		quantity: 1,
		live: true,
		origin: destination.origin,
		lapsedReturner: input.lapsedReturner === true,
		expiresAt: input.expiresAt,
	})
	const session = await stripe.checkout.sessions.create(params, {
		idempotencyKey: 'egghead-subscription-checkout:' + input.attempt,
	})
	if (
		!session.livemode ||
		session.status !== 'open' ||
		session.mode !== 'subscription' ||
		session.customer !== input.customerId ||
		session.metadata?.['egghead_checkout_id'] !== input.attempt ||
		session.metadata?.[LAPSED_RETURNER_MARK] !== (input.lapsedReturner ? '1' : undefined) ||
		(input.expiresAt !== undefined && session.expires_at !== input.expiresAt) ||
		(terms ? !matchesDiscountSession(session, terms) : session.amount_total !== proSeatCents(interval, 1)) ||
		session.currency !== 'usd' ||
		!session.url ||
		new URL(session.url).origin !== 'https://checkout.stripe.com'
	)
		refuse()
	return { id: session.id, url: session.url, expires_at: session.expires_at, livemode: true }
}
