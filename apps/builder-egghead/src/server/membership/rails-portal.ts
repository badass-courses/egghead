import type { MembershipDestination } from '@egghead/core/membership-offer'
import type { MembershipRequest } from '@egghead/core/membership-request'
import { railsPortalRefusal } from '@egghead/core/rails-portal'
import { openPortalSession, paymentFailed, type ChooseProfile } from './portal'
import type { Client } from './requests'

function refuse(): never {
	throw new Error('Membership portal unavailable')
}

/** A plan bought on the old site, which Rails still bills. Web proves the
 * imported owner. The builder proves the Stripe facts with the checks web shares:
 * Rails owns the customer now with no handover scheduled, the plan is egghead's,
 * running and on this customer, and no tag names anyone else. It writes nothing
 * to Stripe. Each later event still goes to whoever owned the customer when it
 * happened, so a handover that starts while the page is open breaks nothing.
 */
export async function railsPortal(
	stripe: Client,
	input: Extract<MembershipRequest, { action: 'rails-portal' }>,
	requestId: string,
	choose: ChooseProfile,
	destination: MembershipDestination,
	now = Math.floor(Date.now() / 1000)
) {
	const customer = await stripe.customers.retrieve(input.customerId)
	const subscription = await stripe.subscriptions.retrieve(input.subscriptionId)
	if (
		customer.id !== input.customerId ||
		subscription.id !== input.subscriptionId ||
		railsPortalRefusal({ customer, subscription, userId: input.userId, now })
	)
		refuse()
	if (input.flow === 'cancel' && !paymentFailed(subscription)) refuse()
	return openPortalSession(
		stripe,
		input,
		await choose(subscription),
		destination,
		'egghead-rails-portal-' + requestId
	)
}
