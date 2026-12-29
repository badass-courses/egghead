import { belongsToEgghead } from '@egghead/core/egghead-tenant'
import type { MembershipRequest } from '@egghead/core/membership-request'
import type { Client } from './requests'
import { errorField } from './session-billing'

/** Which check turned the request down. Fixed words only: no id, no address. */
type Refusal =
	/** Not this dispute, or not a live one. */
	| 'dispute'
	/** Nothing was withdrawn. */
	| 'money'
	/** The charge isn't this customer's, or paid for no plan. */
	| 'charge'
	/** The disputed plan, or the one to end, isn't egghead's. */
	| 'not-egghead'
	/** Stripe doesn't have the plan or shows only part of it, or it isn't this
	 * customer's, or it is in test mode. */
	| 'plan'
	/** The plan was bought after the bank took the money, or in the same second, so a
	 * person decides. */
	| 'newer-plan'
	/** Stripe took the cancel, and the plan still runs. */
	| 'still-running'

export const DISPUTE_REFUSAL = '[dispute] No plan ended'
function refuse(reason: Refusal): never {
	console.warn(DISPUTE_REFUSAL, { reason })
	throw new Error('Membership cancellation unavailable')
}

/** Stripe can't cancel a plan in one of these again, and it grants nothing. */
const ENDED = new Set<string>(['canceled', 'incomplete_expired'])

const idOf = (value: string | { id: string } | null) =>
	typeof value === 'object' ? (value?.id ?? null) : value

async function readPlan(stripe: Client, id: string) {
	const plan = await stripe.subscriptions.retrieve(id).catch((error: unknown) => {
		if (errorField(error, 'code') === 'resource_missing') return null
		throw error
	})
	if (plan && (plan.id !== id || plan.items.has_more)) refuse('plan')
	return plan
}

/** The rule web uses to find the plans, from the same place. */
async function assertEgghead(stripe: Client, plan: unknown) {
	const ours = await belongsToEgghead(plan, async (resource, id) =>
		resource === 'products' ? stripe.products.retrieve(id) : stripe.customers.retrieve(id)
	)
	if (!ours) refuse('not-egghead')
}

type Request = Extract<MembershipRequest, { action: 'dispute-cancel' }>
type Answer = { status: 'cancelled' | 'already-canceled' | 'money-returned' }

/** The bank took a payment back, and web asks to end one plan of that customer.
 * Stripe says whether that is so, not web: the money is gone, the charge was this
 * customer's and paid for an egghead plan, and the plan to end is this customer's
 * and egghead's too. It ends at once, with no credit and no final invoice.
 *
 * `money-returned` ends nothing: the dispute was won, so the member keeps the plan.
 * Asking again is safe: a plan that is over says so. One that Stripe doesn't have is
 * refused, because the wrong id must not pass for a plan that ended.
 */
export async function disputeCancel(stripe: Client, input: Request): Promise<Answer> {
	try {
		return await endPlan(stripe, input)
	} catch (error) {
		// Web raises the alarm. This says why, say a key that may not cancel.
		const type = errorField(error, 'type')
		if (type !== 'none')
			console.warn(DISPUTE_REFUSAL, { reason: 'stripe', type, code: errorField(error, 'code') })
		throw error
	}
}

async function endPlan(stripe: Client, input: Request): Promise<Answer> {
	const dispute = await stripe.disputes.retrieve(input.disputeId, { expand: ['charge.invoice'] })
	if (dispute.id !== input.disputeId || !dispute.livemode) refuse('dispute')

	const { charge } = dispute
	if (typeof charge !== 'object' || idOf(charge.customer) !== input.customerId) refuse('charge')
	const { invoice } = charge
	if (typeof invoice !== 'object' || !invoice) refuse('charge')
	const disputedId = idOf(invoice.subscription)
	if (!disputedId) refuse('charge')

	// Stripe lists what was withdrawn as a negative amount, what came back as a positive one.
	const moved = dispute.balance_transactions.map(({ amount }) => amount)
	if (!moved.some((amount) => amount < 0)) refuse('money')
	const takenAt = Math.max(
		...dispute.balance_transactions.flatMap((entry) => (entry.amount < 0 ? [entry.created] : []))
	)
	if (dispute.status === 'won' || moved.reduce((sum, amount) => sum + amount, 0) >= 0)
		return { status: 'money-returned' }

	const disputed = await readPlan(stripe, disputedId)
	if (!disputed && invoice.lines.has_more) refuse('charge')
	// Stripe no longer has the disputed plan: what its invoice charged for decides.
	await assertEgghead(
		stripe,
		disputed ?? {
			customer: input.customerId,
			items: { data: invoice.lines.data.map((line) => ({ price: line.price ?? undefined })) },
		}
	)

	const plan =
		disputedId === input.subscriptionId ? disputed : await readPlan(stripe, input.subscriptionId)
	if (!plan || !plan.livemode || idOf(plan.customer) !== input.customerId) refuse('plan')
	if (plan !== disputed) await assertEgghead(stripe, plan)
	if (ENDED.has(plan.status)) return { status: 'already-canceled' }
	if (plan.created >= takenAt) refuse('newer-plan')

	try {
		const ended = await stripe.subscriptions.cancel(plan.id, { prorate: false, invoice_now: false })
		if (ended.id === plan.id && ENDED.has(ended.status)) return { status: 'cancelled' }
	} catch (error) {
		// Another request can end it between the read and the cancel.
		const now = await readPlan(stripe, plan.id)
		if (!now) refuse('plan')
		if (ENDED.has(now.status)) return { status: 'already-canceled' }
		throw error
	}
	return refuse('still-running')
}
