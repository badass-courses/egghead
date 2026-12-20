import { isEggheadSubscription } from '@egghead/core/egghead-tenant'
import { isErasureSentinelUser } from '@egghead/core/erasure-sentinel'
import type { MembershipDestination } from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import { finalOwner, ownerAt, readOwnerMarker } from '@egghead/core/owner-timeline'
import { openPortalSession, type PinnedProfile } from './portal'
import type { Client } from './requests'

function refuse(): never {
	throw new Error('Membership portal unavailable')
}
const PORTAL_STATUSES = new Set(['active', 'past_due', 'trialing'])

/** A Rails team subscription CourseBuilder adopted (team seats S5). Web proves the
 * database binding: an `adopted` handover for the mapped Rails source, this user
 * as the team's owner and the customer row's user. The builder proves the Stripe
 * facts before it opens a session: CourseBuilder owns the customer now and has no
 * flip back scheduled, the subscription is egghead's, live, current and on this
 * customer, and no CB tag names anyone else. It writes no Stripe metadata.
 */
export async function adoptedPortal(
	stripe: Client,
	input: Extract<MembershipRequest, { action: 'adopted-portal' }>,
	requestId: string,
	pinned: PinnedProfile,
	destination: MembershipDestination,
	now = Math.floor(Date.now() / 1000)
) {
	const customer = await stripe.customers.retrieve(input.customerId)
	if (
		customer.deleted ||
		!customer.livemode ||
		customer.id !== input.customerId ||
		!customer.email ||
		isErasureSentinelUser({ email: customer.email })
	)
		refuse()
	const marker = readOwnerMarker(customer.metadata)
	if (
		marker.source !== 'explicit' ||
		marker.mirrorMismatch ||
		ownerAt(marker.timeline, now) !== 'cb' ||
		finalOwner(marker.timeline) !== 'cb' ||
		// No flip back may be scheduled, however many entries follow.
		marker.timeline.some((entry) => entry.since > now && entry.owner !== 'cb')
	)
		refuse()
	const tagged = customer.metadata['userId']
	if (tagged !== undefined && tagged !== input.userId) refuse()
	// A CourseBuilder-sold membership has its own portal; keep the two paths apart.
	if (customer.metadata['egghead_checkout'] !== undefined) refuse()
	const subscription = await stripe.subscriptions.retrieve(input.subscriptionId)
	const owner = typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id
	if (
		subscription.id !== input.subscriptionId ||
		!subscription.livemode ||
		owner !== input.customerId ||
		!PORTAL_STATUSES.has(subscription.status) ||
		!isEggheadSubscription(subscription, subscription.metadata)
	)
		refuse()
	const named = subscription.metadata['userId']
	if (named !== undefined && named !== input.userId) refuse()
	// Nothing to cancel once a cancel is scheduled; the regular portal can undo it.
	// The cancel flow is only for a plan Stripe's portal won't cancel: past_due.
	if (input.flow === 'cancel' && (subscription.status !== 'past_due' || subscription.cancel_at_period_end))
		refuse()
	return openPortalSession(
		stripe,
		input,
		pinned,
		destination,
		'egghead-adopted-portal-' + requestId
	)
}
