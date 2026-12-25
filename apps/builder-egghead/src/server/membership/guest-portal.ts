import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import {
	NATIVE_SIGNUP_MARK,
	PRO_PRODUCT,
	isSignupGuestCustomer,
	type MembershipDestination,
} from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import { openPortalSession, type PinnedProfile } from './portal'
import type { Client } from './requests'

function refuse(): never {
	throw new Error('Membership portal unavailable')
}
const PORTAL_STATUSES = new Set(['active', 'past_due', 'trialing'])
// Ended for good, or never became a plan.
const ENDED = new Set(['canceled', 'incomplete_expired'])

/** The stamp a signed-out checkout puts on its subscription: an individual
 * signup or a team signup, bound to exactly this intent and to no user. */
function guestStamp(tags: Record<string, string> | null, signupIntentId: string) {
	if (
		!tags ||
		tags['userId'] ||
		tags['client_id'] ||
		tags['site'] !== 'egghead.io' ||
		tags['egghead_checkout'] !== 'membership-v1' ||
		tags['egghead_owner'] !== 'cb' ||
		tags['signup'] !== NATIVE_SIGNUP_MARK ||
		tags['signup_intent_id'] !== signupIntentId ||
		tags['egghead_checkout_id'] !== signupIntentId ||
		tags['productId'] !== PRO_PRODUCT ||
		!tags['priceId']
	)
		return false
	if (tags['bulk'] === 'false') return !tags['egghead_team']
	return tags['bulk'] === 'true' && tags['egghead_team'] === 'team-volume-v1'
}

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
	pinned: PinnedProfile,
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
			!guestStamp(row.metadata, input.signupIntentId)
		)
			refuse()
		if (row.id === input.subscriptionId) managed = row
		else if (!ENDED.has(row.status)) refuse()
	}
	if (!managed || !PORTAL_STATUSES.has(managed.status)) refuse()
	// The cancel flow is only for a plan Stripe's portal won't cancel: past_due,
	// with no cancel already scheduled (the regular portal can undo that one).
	if (input.flow === 'cancel' && (managed.status !== 'past_due' || managed.cancel_at_period_end))
		refuse()
	return openPortalSession(stripe, input, pinned, destination, 'egghead-guest-portal-' + requestId)
}
