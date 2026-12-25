import { expect, it, vi } from 'vitest'
import { serializeTimeline, type OwnerTimeline } from '@egghead/core/owner-timeline'
import { ERASURE_SENTINEL_EMAIL } from '@egghead/core/erasure-sentinel'
import {
	apex,
	apexCancelProfile,
	apexLive,
	apexProfile,
	cancelProfile,
	customerId,
	fixture,
	id,
	live,
	portal,
	profile,
	setup,
	userId,
} from './membership-fixtures'

// The owner of a plan bought on the old site, which Rails still bills. The
// builder checks only Stripe facts; web proves the imported owner.
const rails = { action: 'rails-portal', userId, customerId, subscriptionId: 'sub_rails' }
const marked = (timeline: OwnerTimeline, owner = 'cb') => ({
	egghead_owner: owner,
	egghead_owner_timeline: serializeTimeline(timeline),
	egghead_owner_generation: '2',
})
const railsCustomer = {
	id: customerId,
	email: 'owner@example.invalid',
	livemode: true,
	deleted: undefined,
	metadata: {},
}
const plan = {
	id: 'sub_rails',
	livemode: true,
	customer: customerId,
	status: 'active',
	cancel_at_period_end: false,
	metadata: {},
	items: { data: [{ price: { id: 'price_rails', product: 'prod_BTdt78mcsaExze' } }] },
}
const session = {
	configuration: profile.id,
	customer: customerId,
	livemode: true,
	url: 'https://billing.stripe.com/p/session/synthetic',
	flow: null,
}
const cancelSession = {
	...session,
	configuration: cancelProfile.id,
	flow: { type: 'subscription_cancel', subscription_cancel: { subscription: plan.id } },
}

async function railsFixture() {
	const f = fixture()
	const stripe = await f.provider()
	const readPlan = vi.fn().mockResolvedValue(plan)
	const updateCustomer = vi.fn()
	const updatePlan = vi.fn()
	Object.assign(stripe.subscriptions, { retrieve: readPlan, update: updatePlan })
	Object.assign(stripe.customers, { update: updateCustomer })
	f.readCustomer.mockResolvedValue(railsCustomer)
	f.openPortal.mockResolvedValue(session)
	return { ...f, readPlan, updateCustomer, updatePlan }
}

it('opens the regular page for a plan Rails bills, writes nothing, and works with sales paused', async () => {
	const f = await railsFixture()
	const result = await f.send(rails, { ...live, EGGHEAD_MEMBERSHIP_SALES: undefined })
	expect(result.status).toBe(200)
	expect(await result.json()).toEqual({ url: session.url })
	expect(f.openPortal).toHaveBeenCalledOnce()
	expect(f.openPortal).toHaveBeenCalledWith(
		{
			customer: customerId,
			configuration: profile.id,
			return_url: 'https://egghead-web.vercel.app/profile',
		},
		{ idempotencyKey: 'egghead-rails-portal-' + id }
	)
	expect(f.updateCustomer).not.toHaveBeenCalled()
	expect(f.updatePlan).not.toHaveBeenCalled()
	expect(f.plans).not.toHaveBeenCalled()
})

it.each([
	['a handback to Rails that has taken effect', { metadata: marked([{ owner: 'cb', since: 0 }, { owner: 'rails', since: 1_700_000_000 }], 'rails') }],
	["the owner's own tag", { metadata: { userId } }],
])('opens for %s', async (_, patch) => {
	const f = await railsFixture()
	f.readCustomer.mockResolvedValue({ ...railsCustomer, ...patch })
	expect((await f.send(rails)).status).toBe(200)
})

it.each([
	['CourseBuilder owns it', { metadata: marked([{ owner: 'rails', since: 0 }, { owner: 'cb', since: 1_700_000_000 }]) }],
	['a handover is scheduled', { metadata: marked([{ owner: 'rails', since: 0 }, { owner: 'cb', since: 4_000_000_000 }]) }],
	[
		'a handover is scheduled, then a handback',
		{
			metadata: marked(
				[
					{ owner: 'rails', since: 0 },
					{ owner: 'cb', since: 4_000_000_000 },
					{ owner: 'rails', since: 4_100_000_000 },
				],
				'rails'
			),
		},
	],
	['its marker is unreadable', { metadata: { egghead_owner_timeline: 'nonsense' } }],
	['its marker disagrees with itself', { metadata: marked([{ owner: 'rails', since: 0 }], 'cb') }],
	['its tag names someone else', { metadata: { userId: 'user_other' } }],
	['the new site sold it', { metadata: { egghead_checkout: 'membership-v1' } }],
	['it was deleted', { deleted: true }],
	['it is in test mode', { livemode: false }],
	['it is another customer', { id: 'cus_other' }],
	['it has no address', { email: null }],
	['it was erased', { email: ERASURE_SENTINEL_EMAIL }],
])('refuses the customer when %s', async (_, patch) => {
	const f = await railsFixture()
	f.readCustomer.mockResolvedValue({ ...railsCustomer, ...patch })
	expect((await f.send(rails)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it.each([
	['is on another customer', { customer: 'cus_other' }],
	['is another plan', { id: 'sub_other' }],
	['is in test mode', { livemode: false }],
	['has ended', { status: 'canceled' }],
	['is unpaid', { status: 'unpaid' }],
	['is paused', { status: 'paused' }],
	['was never paid', { status: 'incomplete' }],
	["belongs to another site", { metadata: { site: 'other-site' } }],
	['names someone else', { metadata: { userId: 'user_other' } }],
	["is not in egghead's catalogue", { items: { data: [{ price: { id: 'price_other', product: 'prod_other' } }] } }],
])('refuses the plan when it %s', async (_, patch) => {
	const f = await railsFixture()
	f.readPlan.mockResolvedValue({ ...plan, ...patch })
	expect((await f.send(rails)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it("refuses when Stripe answers with another customer and that customer's plan", async () => {
	const f = await railsFixture()
	f.readCustomer.mockResolvedValue({ ...railsCustomer, id: 'cus_other' })
	f.readPlan.mockResolvedValue({ ...plan, customer: 'cus_other' })
	expect((await f.send(rails)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it('cancels only a past-due plan with no cancel scheduled, on the cancel page', async () => {
	const f = await railsFixture()
	f.openPortal.mockResolvedValue(cancelSession)
	f.readPlan.mockResolvedValue({ ...plan, status: 'past_due' })
	expect((await f.send({ ...rails, flow: 'cancel' })).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledOnce()
	expect(f.openPortal).toHaveBeenCalledWith(
		expect.objectContaining({
			configuration: cancelProfile.id,
			flow_data: expect.objectContaining({ subscription_cancel: { subscription: plan.id } }),
		}),
		{ idempotencyKey: 'egghead-rails-portal-' + id + '-cancel' }
	)
	const refused = await Promise.all(
		[
			{ status: 'active' },
			{ status: 'trialing' },
			{ status: 'past_due', cancel_at_period_end: true },
		].map(async (patch) => {
			const each = await railsFixture()
			each.readPlan.mockResolvedValue({ ...plan, ...patch })
			const { status } = await each.send({ ...rails, flow: 'cancel' })
			expect(each.openPortal).not.toHaveBeenCalled()
			return status
		})
	)
	expect(refused).toEqual([503, 503, 503])
})

it('takes only the exact request', async () => {
	const f = await railsFixture()
	f.provider.mockClear()
	const inputs = [
		{ ...rails, flow: 'update' },
		{ ...rails, metadata: {} },
		{ ...rails, return_url: 'https://example.invalid' },
		{ ...rails, subscriptionId: 'sub_' },
		{ ...rails, userId: 'erased' },
	]
	const statuses = await Promise.all(inputs.map(async (input) => (await f.send(input)).status))
	expect(statuses).toEqual(inputs.map(() => 400))
	expect(f.provider).not.toHaveBeenCalled()
})

it('needs the apex flag exactly when the destination is the apex', async () => {
	const f = await railsFixture()
	f.getProfile.mockResolvedValue(apexProfile)
	expect((await f.send(rails, apexLive)).status).toBe(503)
	expect((await f.send({ ...rails, apex: true }, live)).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
	expect((await f.send({ ...rails, apex: true }, apexLive)).status).toBe(200)
	expect(f.openPortal.mock.calls[0]?.[0]).toMatchObject({ return_url: apex + '/profile' })
})

// The page for egghead.io shows past invoices and the page in use until then
// doesn't. Each address refuses the other's setting, for every kind of member.
const invoices = (row: typeof profile, enabled: boolean) => ({
	...row,
	features: { ...row.features, invoice_history: { enabled } },
})
it.each([
	['the apex page', true, apexProfile, true, 200],
	['the apex page', true, apexProfile, false, 503],
	['the page in use now', false, profile, false, 200],
	['the page in use now', false, profile, true, 503],
])('%s (apex %s) with invoices set to the given state answers as listed', async (_, atApex, row, shown, status) => {
	const env = atApex ? apexLive : live
	const at = atApex ? { apex: true } : {}
	const [old, native] = [await railsFixture(), fixture()]
	native.openPortal.mockResolvedValue(session)
	native.plans.mockResolvedValue({ has_more: false, data: [native.plan] })
	for (const f of [old, native]) f.getProfile.mockResolvedValue(invoices(row, shown))
	const answers = [await old.send({ ...rails, ...at }, env), await native.send({ ...portal, ...at }, env)]
	expect(answers.map((answer) => answer.status)).toEqual([status, status])
})

it.each([
	['the apex', apex, apexProfile, true],
	['the address in use now', undefined, profile, false],
])('sets up the page for %s with the right invoice setting', async (_, origin, row, enabled) => {
	const f = fixture()
	f.createProfile.mockResolvedValue(row)
	f.getProfile.mockResolvedValue(row)
	expect((await f.provision({ ...setup, EGGHEAD_MEMBERSHIP_ORIGIN: origin })).status).toBe(200)
	expect(f.createProfile.mock.calls[0]?.[0]).toMatchObject({
		features: { invoice_history: { enabled } },
	})
})

it('never shows invoices on the cancel page, at either address', async () => {
	const cases = [
		{ row: apexCancelProfile, env: apexLive, at: { apex: true } },
		{ row: cancelProfile, env: live, at: {} },
	]
	const answers = await Promise.all(
		cases.flatMap(({ row, env, at }) =>
			[false, true].map(async (enabled) => {
				const f = await railsFixture()
				f.readPlan.mockResolvedValue({ ...plan, status: 'past_due' })
				f.openPortal.mockResolvedValue(cancelSession)
				f.getProfile.mockResolvedValue({
					...row,
					features: { ...row.features, invoice_history: { enabled } },
				})
				return (await f.send({ ...rails, ...at, flow: 'cancel' }, env)).status
			})
		)
	)
	expect(answers).toEqual([200, 503, 200, 503])
})
