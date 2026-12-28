import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import { isSignupGuestCustomer, type MembershipDestination } from '@egghead/core/membership-offer'
import { isGuestOrder } from '@egghead/core/own-plan'
import type { MembershipRequest } from '@egghead/core/membership-request'
import { openPortalSession, paymentFailed, type ChooseProfile } from './portal'
import type { Client } from './requests'

function refuse(): never {
	throw new Error('Membership portal unavailable')
}
const PORTAL_STATUSES = new Set(['active', 'past_due', 'trialing'])
// Ended for good, or never became a plan.
const ENDED = new Set(['canceled', 'incomplete_expired'])

/**
 * Someone who bought while signed out. Their Stripe customer and plan carry the
 * signup intent, never a user id, and nothing re-tags them after payment. Web
 * proves from its own records that this user owns that intent, customer and
 * subscription. The builder proves the Stripe facts: the customer is the guest
 * customer for exactly that intent, the managed plan is live, current and
 * stamped for the same intent, and every other plan on the customer is that
 * same guest's ended attempt. It writes no Stripe metadata.
 */
export async function guestPortal(
	stripe: Client,
	input: Extract<MembershipRequest, { action: 'guest-portal' }>,
	requestId: string,
	choose: ChooseProfile,
	destination: MembershipDestination
) {
	const customer = await stripe.customers.retrieve(input.customerId)
	if (
		customer.deleted ||
		!customer.livemode ||
		customer.id !== input.customerId ||
		!customer.email ||
		isErasureSentinelUser({ email: customer.email }) ||
		!isSignupGuestCustomer(customer.metadata, input.signupIntentId)
	)
		refuse()
	const subscriptions = await stripe.subscriptions.list({
		customer: input.customerId,
		status: 'all',
		limit: 100,
	})
	if (subscriptions.has_more) refuse()
	let managed: (typeof subscriptions.data)[number] | undefined
	for (const row of subscriptions.data) {
		if (
			!row.livemode ||
			row.customer !== input.customerId ||
			!isGuestOrder(row.metadata, input.signupIntentId)
		)
			refuse()
		if (row.id === input.subscriptionId) managed = row
		else if (!ENDED.has(row.status)) refuse()
	}
	if (!managed || !PORTAL_STATUSES.has(managed.status)) refuse()
	if (input.flow === 'cancel' && !paymentFailed(managed)) refuse()
	return openPortalSession(stripe, input, await choose(managed), destination, 'egghead-guest-portal-' + requestId)
}
