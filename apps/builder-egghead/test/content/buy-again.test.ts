import { expect, it, vi } from 'vitest'
import { isUserOrder } from '@egghead/core/own-plan'
import { membershipCustomerMetadata, signupGuestCustomerMetadata } from '@egghead/core/membership-offer'
import { BILLING_ALERTS } from '../../src/server/membership/session-billing'
import {
	customerId,
	expire,
	fixture,
	guest,
	intentId,
	portal,
	profile,
	sale,
	signupFixture,
	teamFixture,
	userId,
} from './membership-fixtures'

// Someone whose plan here has ended buys again on the customer they already have.
// That customer names them, or it came from a signed-out purchase and names only
// that purchase's intent. Then web says which intent, and it has to match.
const otherIntent = '7b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e'
const ended = { status: 'canceled', ended_at: 1_700_000_000 }
const guestStamp = signupFixture().params.subscription_data.metadata
const teamStamp = teamFixture(true).params.subscription_data.metadata

/** The buyer's customer, the plans on it, and what Stripe says they owe. */
function buyer(signedOut: boolean) {
	const f = fixture()
	const id = signedOut ? guest.id : customerId
	const record = {
		id,
		email: guest.email,
		livemode: true,
		balance: 0,
		metadata: signedOut ? guest.metadata : membershipCustomerMetadata(userId),
	}
	const named = signedOut ? { customerId: id, signupIntentId: intentId } : {}
	const plan = {
		livemode: true,
		id: 'sub_ended',
		customer: id,
		metadata: signedOut ? guestStamp : f.plan.metadata,
		...ended,
	}
	const session = { ...f.session, customer: id }
	f.readCustomer.mockResolvedValue(record)
	f.plans.mockResolvedValue({ has_more: false, data: [plan] })
	f.invoices.mockResolvedValue({ has_more: false, data: [] })
	f.open.mockResolvedValue(session)
	f.lookup.mockResolvedValue(session)
	f.close.mockResolvedValue({ ...session, status: 'expired' })
	f.openPortal.mockResolvedValue({
		configuration: profile.id,
		customer: id,
		livemode: true,
		url: 'https://billing.stripe.com/p/session/synthetic',
	})
	/** The second plan, running beside the ended first one. */
	const current = { ...plan, id: portal.subscriptionId, metadata: f.order.metadata, status: 'active', ended_at: null }
	return {
		...f,
		record,
		plan,
		current,
		running: () => f.plans.mockResolvedValue({ has_more: false, data: [current, plan] }),
		alone: () => f.plans.mockResolvedValue({ has_more: false, data: [current] }),
		buy: { ...sale, ...named },
		close: { ...expire, ...named },
		manage: { ...portal, ...named },
		shut: f.close,
	}
}
const both = [
	['a customer that names them', false],
	["a signed-out purchase's customer", true],
] as const

it.each(both)('sells a second plan on %s once the first has ended', async (_, signedOut) => {
	const f = buyer(signedOut)
	expect((await f.send(f.buy)).status).toBe(200)
	const [params] = f.open.mock.calls[0] ?? []
	expect(params).toMatchObject({ customer: f.record.id, client_reference_id: userId })
	// The new plan names the user, also on a customer that doesn't.
	expect(isUserOrder(params.subscription_data.metadata, userId)).toBe(true)
	for (const status of ['open', 'uncollectible', 'draft'])
		expect(f.invoices).toHaveBeenCalledWith({ customer: f.record.id, status, limit: 1 })
	// Stripe leaves ended plans out unless it is asked for all of them.
	expect(f.plans).toHaveBeenCalledWith({ customer: f.record.id, status: 'all', limit: 100 })
	// Nothing is written on the customer itself.
	expect(f.createCustomer).not.toHaveBeenCalled()
})

it('sells again after an ended team order of their own, and reads no invoices without an ended plan', async () => {
	const f = buyer(false)
	f.plans.mockResolvedValueOnce({ has_more: false, data: [{ ...f.plan, metadata: teamStamp }] })
	expect((await f.send(f.buy)).status).toBe(200)
	f.invoices.mockClear()
	f.plans.mockResolvedValueOnce({
		has_more: false,
		data: [{ ...f.plan, status: 'incomplete_expired', ended_at: null }],
	})
	expect((await f.send(f.buy)).status).toBe(200)
	expect(f.invoices).not.toHaveBeenCalled()
})

it.each(both)('sells a third plan on %s once both earlier ones are over', async (_, signedOut) => {
	const f = buyer(signedOut)
	const second = { ...f.plan, id: 'sub_second', metadata: f.order.metadata }
	f.plans.mockResolvedValue({ has_more: false, data: [second, f.plan] })
	expect((await f.send(f.buy)).status).toBe(200)
	// A list cut short may leave out the one that still runs.
	f.plans.mockResolvedValue({ has_more: true, data: [second, f.plan] })
	expect((await f.send(f.buy)).status).toBe(503)
	expect(f.open).toHaveBeenCalledOnce()
})

it.each(both)('refuses a second plan on %s while anything else is there', async (_, signedOut) => {
	const f = buyer(signedOut)
	const plans = [
		{ ...f.plan, status: 'active', ended_at: null },
		{ ...f.plan, status: 'active', ended_at: null, cancel_at_period_end: true },
		{ ...f.plan, status: 'past_due', ended_at: null },
		{ ...f.plan, status: 'unpaid' },
		{ ...f.plan, status: 'incomplete', ended_at: null },
		// Stripe gives no date for the end.
		{ ...f.plan, ended_at: null },
		// Another person's, another intent's, or not stamped at all.
		{ ...f.plan, metadata: { ...f.order.metadata, userId: 'other' } },
		{
			...f.plan,
			metadata: { ...guestStamp, signup_intent_id: otherIntent, egghead_checkout_id: otherIntent },
		},
		{ ...f.plan, metadata: {} },
		{ ...f.plan, livemode: false },
	]
	for (const plan of plans)
		// Alone, and before or after one that is fine.
		for (const data of [[plan], [f.plan, plan], [plan, f.plan]]) {
			f.plans.mockResolvedValueOnce({ has_more: false, data })
			expect((await f.send(f.buy)).status, JSON.stringify(data)).toBe(503)
		}
	expect(f.open).not.toHaveBeenCalled()
})

it.each(both)('refuses a second plan on %s while money is owed', async (_, signedOut) => {
	const f = buyer(signedOut)
	for (const owed of ['open', 'uncollectible', 'draft']) {
		f.invoices.mockImplementation(async ({ status }: { status: string }) => ({
			has_more: false,
			data: status === owed ? [{ id: 'in_synthetic' }] : [],
		}))
		expect((await f.send(f.buy)).status, owed).toBe(503)
	}
	f.invoices.mockResolvedValue({ has_more: false, data: [] })
	f.readCustomer.mockResolvedValue({ ...f.record, balance: 100 })
	expect((await f.send(f.buy)).status).toBe(503)
	f.readCustomer.mockResolvedValue(f.record)
	f.invoices.mockRejectedValue(new Error('outage'))
	expect((await f.send(f.buy)).status).toBe(503)
	expect(f.open).not.toHaveBeenCalled()
})

it("says so when builder's key can't read what they owe, and sells nothing", async () => {
	const f = buyer(false)
	const log = vi.spyOn(console, 'error').mockImplementation(() => {})
	const refusedWith = async (type: string) => {
		log.mockClear()
		f.invoices.mockRejectedValue(Object.assign(new Error('key rk_live_x'), { type }))
		expect((await f.send(f.buy)).status, type).toBe(503)
		return log.mock.calls
	}
	for (const type of ['StripePermissionError', 'StripeAuthenticationError'])
		expect(await refusedWith(type)).toEqual([[BILLING_ALERTS.individual.forbidden]])
	// These pass, so the buyer can try again.
	for (const type of ['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError'])
		expect(await refusedWith(type)).toEqual([])
	expect(f.open).not.toHaveBeenCalled()
	log.mockRestore()
})

it('takes a customer only as what it is: named by user, or by exactly this intent', async () => {
	const signedIn = buyer(false)
	const signedOut = buyer(true)
	// Each request goes through with the right customer.
	for (const f of [signedIn, signedOut]) {
		expect((await f.send(f.buy)).status).toBe(200)
		expect((await f.send(f.close)).status).toBe(200)
		f.running()
		expect((await f.send(f.manage)).status).toBe(200)
		f.alone()
		expect((await f.send(f.manage)).status).toBe(200)
		for (const call of [f.open, f.shut, f.openPortal]) call.mockClear()
	}
	const refused = async (f: typeof signedIn, extra: object) => {
		f.running()
		expect((await f.send({ ...f.close, ...extra })).status).toBe(503)
		expect((await f.send({ ...f.manage, ...extra })).status).toBe(503)
		// The one plan here names the user, so nothing but the customer can refuse.
		f.alone()
		expect((await f.send({ ...f.manage, ...extra })).status).toBe(503)
		f.plans.mockResolvedValue({ has_more: false, data: [f.plan] })
		expect((await f.send({ ...f.buy, ...extra })).status).toBe(503)
	}
	// The customer names the user, but web sent an intent.
	await refused(signedIn, { signupIntentId: intentId })
	// It names an intent, and web sent another one, or none.
	await refused(signedOut, { signupIntentId: otherIntent })
	await refused(signedOut, { signupIntentId: undefined })
	// It names both.
	signedOut.readCustomer.mockResolvedValue({
		...signedOut.record,
		metadata: { ...signupGuestCustomerMetadata(intentId), userId },
	})
	await refused(signedOut, {})
	for (const f of [signedIn, signedOut]) {
		expect(f.open).not.toHaveBeenCalled()
		expect(f.shut).not.toHaveBeenCalled()
		expect(f.openPortal).not.toHaveBeenCalled()
	}
	expect((await signedOut.send({ ...signedOut.buy, signupIntentId: 'not-an-intent' })).status).toBe(400)
})

it.each(both)('expires the second checkout on %s', async (_, signedOut) => {
	const f = buyer(signedOut)
	expect(await (await f.send(f.close)).json()).toEqual({ status: 'expired' })
	expect(f.shut).toHaveBeenCalledOnce()
})

it.each(both)('opens Manage for the second plan on %s, beside the ended one', async (_, signedOut) => {
	const f = buyer(signedOut)
	const { current } = f
	const show = (...data: object[]) => f.plans.mockResolvedValueOnce({ has_more: false, data })
	show(current, f.plan)
	expect((await f.send(f.manage)).status).toBe(200)
	// Looser than a sale on purpose: a canceled plan without its end date never hides the bill.
	show(current, { ...f.plan, ended_at: null })
	expect((await f.send(f.manage)).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledTimes(2)
	// The first plan again: a page opens for it only on the signed-out path.
	if (signedOut) {
		show({ ...f.plan, id: current.id }, { ...f.plan, id: 'sub_other' })
		expect((await f.send(f.manage)).status).toBe(503)
	}
	for (const other of [
		{ ...f.plan, status: 'active' },
		{ ...f.plan, metadata: { ...f.order.metadata, userId: 'other' } },
		{ ...f.plan, metadata: {} },
	]) {
		show(current, other)
		expect((await f.send(f.manage)).status).toBe(503)
	}
	expect(f.openPortal).toHaveBeenCalledTimes(2)
})
