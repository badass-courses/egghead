import { expect, it, vi } from 'vitest'
import { serializeTimeline, type OwnerTimeline } from '@egghead/core/owner-timeline'
import { customer, customerId, fixture, id, live, portal, profile, userId } from './membership-fixtures'

// The owner of a Rails team CourseBuilder adopted (team seats S5). The builder
// checks only Stripe facts; web proves the adoption record and owner binding.
const adopted = { action: 'adopted-portal', userId, customerId, subscriptionId: 'sub_adopted' }
const cbSince = (timeline: OwnerTimeline, owner = 'cb') => ({
	egghead_owner: owner,
	egghead_owner_timeline: serializeTimeline(timeline),
	egghead_owner_generation: '2',
})
const adoptedCustomer = {
	id: customerId,
	email: 'owner@example.invalid',
	livemode: true,
	deleted: undefined,
	metadata: cbSince([
		{ owner: 'rails', since: 0 },
		{ owner: 'cb', since: 1_700_000_000 },
	]),
}
const teamPlan = {
	id: 'sub_adopted',
	livemode: true,
	customer: customerId,
	status: 'active',
	cancel_at_period_end: false,
	metadata: {},
	items: { data: [{ price: { id: 'price_rails_team', product: 'prod_BTdt78mcsaExze' } }] },
}
const session = {
	configuration: profile.id,
	customer: customerId,
	livemode: true,
	url: 'https://billing.stripe.com/p/session/synthetic',
	flow: null,
}
const cancelFlow = (subscription: string) => ({
	type: 'subscription_cancel',
	subscription_cancel: { subscription },
})
const returnUrl = 'https://egghead-web.vercel.app/profile'

async function adoptedFixture() {
	const f = fixture()
	const stripe = await f.provider()
	const readPlan = vi.fn().mockResolvedValue(teamPlan)
	const updateCustomer = vi.fn()
	const updatePlan = vi.fn()
	Object.assign(stripe.subscriptions, { retrieve: readPlan, update: updatePlan })
	Object.assign(stripe.customers, { update: updateCustomer })
	f.readCustomer.mockResolvedValue(adoptedCustomer)
	f.openPortal.mockResolvedValue(session)
	f.provider.mockClear()
	return { ...f, readPlan, updateCustomer, updatePlan }
}

it('opens the adopted owner a portal session with no metadata writes, even with sales paused', async () => {
	const f = await adoptedFixture()
	const paused = { ...live, EGGHEAD_MEMBERSHIP_SALES: undefined }
	const result = await f.send(adopted, paused)
	expect(result.status).toBe(200)
	expect(await result.json()).toEqual({ url: session.url })
	expect(f.readCustomer).toHaveBeenCalledWith(customerId)
	expect(f.readPlan).toHaveBeenCalledWith('sub_adopted')
	expect(f.openPortal).toHaveBeenCalledWith(
		{ customer: customerId, configuration: profile.id, return_url: returnUrl },
		{ idempotencyKey: 'egghead-adopted-portal-' + id }
	)
	// No CB membership tag gets stamped, and the native list check never runs.
	expect(f.updateCustomer).not.toHaveBeenCalled()
	expect(f.updatePlan).not.toHaveBeenCalled()
	expect(f.plans).not.toHaveBeenCalled()
})

it('opens the cancel deep link for a past_due adopted plan and reads the flow back', async () => {
	const f = await adoptedFixture()
	f.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	f.openPortal.mockResolvedValue({ ...session, flow: cancelFlow('sub_adopted') })
	expect((await f.send({ ...adopted, flow: 'cancel' })).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledWith(
		{
			customer: customerId,
			configuration: profile.id,
			return_url: returnUrl,
			flow_data: {
				type: 'subscription_cancel',
				subscription_cancel: { subscription: 'sub_adopted' },
				after_completion: { type: 'redirect', redirect: { return_url: returnUrl } },
			},
		},
		{ idempotencyKey: 'egghead-adopted-portal-' + id + '-cancel' }
	)
})

it.each([
	['no cancel flow', { ...adopted, flow: 'cancel' }, null],
	['a cancel flow for another plan', { ...adopted, flow: 'cancel' }, cancelFlow('sub_other')],
	['a plain request answered with a flow', adopted, cancelFlow('sub_adopted')],
])('refuses a portal session read back with %s', async (_, input, flow) => {
	const f = await adoptedFixture()
	f.openPortal.mockResolvedValue({ ...session, flow })
	expect((await f.send(input)).status).toBe(503)
})

it('refuses an adopted portal unless Stripe says CourseBuilder owns this egghead plan', async () => {
	const f = await adoptedFixture()
	const customerCases = [
		// A regular member: membership tag, no owner timeline.
		customer,
		{ ...adoptedCustomer, metadata: cbSince([{ owner: 'rails', since: 0 }], 'rails') },
		// A flip back to Rails already scheduled (the mirror names the final owner).
		{
			...adoptedCustomer,
			metadata: cbSince(
				[
					{ owner: 'rails', since: 0 },
					{ owner: 'cb', since: 1_700_000_000 },
					{ owner: 'rails', since: 4_000_000_000 },
				],
				'rails'
			),
		},
		// The flip to CourseBuilder has not taken effect yet.
		{
			...adoptedCustomer,
			metadata: cbSince([
				{ owner: 'rails', since: 0 },
				{ owner: 'cb', since: 4_000_000_000 },
			]),
		},
		{ ...adoptedCustomer, metadata: { ...adoptedCustomer.metadata, egghead_owner: 'rails' } },
		{ ...adoptedCustomer, metadata: { ...adoptedCustomer.metadata, userId: 'user_other' } },
		{ ...adoptedCustomer, deleted: true },
		{ ...adoptedCustomer, livemode: false },
		{ ...adoptedCustomer, id: 'cus_other' },
		{ ...adoptedCustomer, email: null },
	]
	const refusedCustomers = await Promise.all(
		customerCases.map(async (row) => {
			const each = await adoptedFixture()
			each.readCustomer.mockResolvedValue(row)
			const status = (await each.send(adopted)).status
			expect(each.openPortal).not.toHaveBeenCalled()
			return status
		})
	)
	expect(refusedCustomers).toEqual(customerCases.map(() => 503))
	const planCases = [
		{ ...teamPlan, customer: 'cus_other' },
		{ ...teamPlan, id: 'sub_other' },
		{ ...teamPlan, livemode: false },
		{ ...teamPlan, status: 'canceled' },
		{ ...teamPlan, status: 'incomplete' },
		{ ...teamPlan, metadata: { site: 'other-site' } },
		{ ...teamPlan, metadata: { userId: 'user_other' } },
		{ ...teamPlan, items: { data: [{ price: { id: 'price_other', product: 'prod_other' } }] } },
	]
	const refusedPlans = await Promise.all(
		planCases.map(async (row) => {
			const each = await adoptedFixture()
			each.readPlan.mockResolvedValue(row)
			const status = (await each.send(adopted)).status
			expect(each.openPortal).not.toHaveBeenCalled()
			return status
		})
	)
	expect(refusedPlans).toEqual(planCases.map(() => 503))
	// Nothing to cancel once a cancel is scheduled.
	f.readPlan.mockResolvedValueOnce({ ...teamPlan, status: 'past_due', cancel_at_period_end: true })
	expect((await f.send({ ...adopted, flow: 'cancel' })).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
	// The same facts with the owner's own tags open a session.
	f.readCustomer.mockResolvedValueOnce({
		...adoptedCustomer,
		metadata: { ...adoptedCustomer.metadata, userId },
	})
	f.readPlan.mockResolvedValueOnce({ ...teamPlan, metadata: { userId, site: 'egghead.io' } })
	expect((await f.send(adopted)).status).toBe(200)
})

it('takes only the bound adopted-portal and cancel shapes', async () => {
	const f = await adoptedFixture()
	const inputs = [
		{ ...adopted, flow: 'update' },
		{ ...adopted, metadata: {} },
		{ ...adopted, return_url: 'https://example.invalid' },
		{ ...adopted, subscriptionId: 'sub_' },
		{ ...portal, flow: 'pause' },
	]
	const statuses = await Promise.all(inputs.map(async (input) => (await f.send(input)).status))
	expect(statuses).toEqual(inputs.map(() => 400))
	expect(f.provider).not.toHaveBeenCalled()
})

it("opens the native member's cancel deep link for a past_due plan and refuses a scheduled cancel", async () => {
	const f = fixture()
	const plan = { ...f.plan, status: 'past_due', cancel_at_period_end: false }
	f.plans.mockResolvedValue({ has_more: false, data: [plan] })
	f.openPortal.mockResolvedValue({
		...session,
		flow: cancelFlow(portal.subscriptionId),
	})
	expect((await f.send({ ...portal, flow: 'cancel' })).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledWith(
		{
			customer: customerId,
			configuration: profile.id,
			return_url: returnUrl,
			flow_data: {
				type: 'subscription_cancel',
				subscription_cancel: { subscription: portal.subscriptionId },
				after_completion: { type: 'redirect', redirect: { return_url: returnUrl } },
			},
		},
		{ idempotencyKey: 'egghead-pro-portal-' + id + '-cancel' }
	)
	expect(f.openPortal).toHaveBeenCalledOnce()
})

it.each([
	['a scheduled cancel', { cancel_at_period_end: true }],
	['a canceled plan', { status: 'canceled' }],
])("refuses the native member's cancel flow for %s", async (_, patch) => {
	const f = fixture()
	f.plans.mockResolvedValue({ has_more: false, data: [{ ...f.plan, ...patch }] })
	expect((await f.send({ ...portal, flow: 'cancel' })).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})
