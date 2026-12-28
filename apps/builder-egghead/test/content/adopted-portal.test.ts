import { expect, it, vi } from 'vitest'
import { serializeTimeline, type OwnerTimeline } from '@egghead/core/owner-timeline'
import { ERASURE_SENTINEL_EMAIL } from '@egghead/core/erasure-sentinel'
import { membershipDestination } from '@egghead/core/membership-offer'
import type { Client } from '../../src/server/membership/requests'
import { checkProfile, openPortalSession } from '../../src/server/membership/portal'
import {
	cancelProfile,
	customer,
	customerId,
	fixture,
	id,
	live,
	portal,
	profile,
	userId,
} from './membership-fixtures'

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
/** What Stripe returns for a cancel deep link on the cancel profile. */
const cancelSession = (subscription: string) => ({
	...session,
	configuration: cancelProfile.id,
	flow: cancelFlow(subscription),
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
	f.openPortal.mockResolvedValue(cancelSession('sub_adopted'))
	expect((await f.send({ ...adopted, flow: 'cancel' })).status).toBe(200)
	expect(f.getProfile).toHaveBeenCalledWith(cancelProfile.id)
	expect(f.getProfile).not.toHaveBeenCalledWith(profile.id)
	expect(f.openPortal).toHaveBeenCalledWith(
		{
			customer: customerId,
			configuration: cancelProfile.id,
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
	['no cancel flow', { ...adopted, flow: 'cancel' }, { ...cancelSession('sub_adopted'), flow: null }],
	['a cancel flow for another plan', { ...adopted, flow: 'cancel' }, cancelSession('sub_other')],
	['a cancel on the Manage profile', { ...adopted, flow: 'cancel' }, { ...cancelSession('sub_adopted'), configuration: profile.id }],
	['a plain request answered with a flow', adopted, { ...session, flow: cancelFlow('sub_adopted') }],
	['a plain request on the cancel profile', adopted, { ...session, configuration: cancelProfile.id }],
])('refuses a portal session read back with %s', async (_, input, answer) => {
	const f = await adoptedFixture()
	f.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	f.openPortal.mockResolvedValue(answer)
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

// CHECKOUT.md: the adopted portal takes only an active, past_due or trialing
// plan, and relies on Stripe canceling after the last retry.
it.each(['unpaid', 'paused'])('refuses an adopted plan Stripe marks %s, for the portal and the cancel flow', async (status) => {
	const f = await adoptedFixture()
	f.readPlan.mockResolvedValue({ ...teamPlan, status })
	expect((await f.send(adopted)).status).toBe(503)
	expect((await f.send({ ...adopted, flow: 'cancel' })).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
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
	f.openPortal.mockResolvedValue(cancelSession(portal.subscriptionId))
	expect((await f.send({ ...portal, flow: 'cancel' })).status).toBe(200)
	expect(f.openPortal).toHaveBeenCalledWith(
		{
			customer: customerId,
			configuration: cancelProfile.id,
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
	['a scheduled cancel', { status: 'past_due', cancel_at_period_end: true }],
	['a canceled plan', { status: 'canceled' }],
	// An active or trialing plan cancels in Stripe's own portal, at period end.
	['an active plan', { status: 'active' }],
	['a trialing plan', { status: 'trialing' }],
])("refuses the native member's cancel flow for %s", async (_, patch) => {
	const f = fixture()
	f.plans.mockResolvedValue({ has_more: false, data: [{ ...f.plan, ...patch }] })
	expect((await f.send({ ...portal, flow: 'cancel' })).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

it.each([
	['an active plan', { status: 'active' }],
	['a trialing plan', { status: 'trialing' }],
])('refuses the adopted cancel flow for %s: it cancels immediately', async (_, patch) => {
	const f = await adoptedFixture()
	f.readPlan.mockResolvedValue({ ...teamPlan, ...patch })
	expect((await f.send({ ...adopted, flow: 'cancel' })).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

// The past_due cancel must end collection of the failed renewal, which only an
// immediate cancel does. Any cancel profile that would cancel at period end, or
// let the payer change plan, seats or card, never opens a session.
it.each([
	['cancel at period end', { subscription_cancel: { ...cancelProfile.features.subscription_cancel, mode: 'at_period_end' } }],
	['a proration', { subscription_cancel: { ...cancelProfile.features.subscription_cancel, proration_behavior: 'create_prorations' } }],
	['cancel reasons asked', { subscription_cancel: { ...cancelProfile.features.subscription_cancel, cancellation_reason: { enabled: true, options: [] } } }],
	['cancel off', { subscription_cancel: { ...cancelProfile.features.subscription_cancel, enabled: false } }],
	['plan and quantity changes', { subscription_update: { enabled: true } }],
	['card updates', { payment_method_update: { enabled: true } }],
	['invoice history', { invoice_history: { enabled: true } }],
	['customer updates', { customer_update: { enabled: true } }],
])('refuses a cancel profile with %s', async (_, features) => {
	const [native, team] = await Promise.all([Promise.resolve(fixture()), adoptedFixture()])
	const broken = { ...cancelProfile, features: { ...cancelProfile.features, ...features } }
	native.getProfile.mockResolvedValue(broken)
	team.getProfile.mockResolvedValue(broken)
	native.plans.mockResolvedValue({ has_more: false, data: [{ ...native.plan, status: 'past_due' }] })
	team.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	const statuses = await Promise.all([
		native.send({ ...portal, flow: 'cancel' }),
		team.send({ ...adopted, flow: 'cancel' }),
	])
	expect(statuses.map((r) => r.status)).toEqual([503, 503])
	expect(native.openPortal).not.toHaveBeenCalled()
	expect(team.openPortal).not.toHaveBeenCalled()
})

it.each([
	['the Manage label', { metadata: { egghead_portal: profile.metadata.egghead_portal } }],
	['the account default', { is_default: true }],
	['a test-mode profile', { livemode: false }],
	['an inactive profile', { active: false }],
	['another return URL', { default_return_url: 'https://example.invalid/profile' }],
])('refuses a cancel profile with %s', async (_, patch) => {
	const f = await adoptedFixture()
	f.getProfile.mockResolvedValue({ ...cancelProfile, ...patch })
	f.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	expect((await f.send({ ...adopted, flow: 'cancel' })).status).toBe(503)
	expect(f.openPortal).not.toHaveBeenCalled()
})

// The deploy and the env var aren't set together: until the cancel profile is
// pinned and reads back, only the cancel flow refuses. Manage keeps working.
it.each([
	['unset', { ...live, SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION: undefined }],
	['the Manage profile', { ...live, SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION: profile.id }],
	['malformed', { ...live, SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION: 'bpc_x;y' }],
])('refuses only the cancel flow while the cancel profile is %s', async (_, env) => {
	const [native, team] = await Promise.all([Promise.resolve(fixture()), adoptedFixture()])
	native.plans.mockResolvedValue({ has_more: false, data: [{ ...native.plan, status: 'past_due' }] })
	team.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	native.openPortal.mockResolvedValue(session)
	const cancels = await Promise.all([
		native.send({ ...portal, flow: 'cancel' }, env),
		team.send({ ...adopted, flow: 'cancel' }, env),
	])
	expect(cancels.map((r) => r.status)).toEqual([503, 503])
	expect(native.openPortal).not.toHaveBeenCalled()
	expect(team.openPortal).not.toHaveBeenCalled()
	const manages = await Promise.all([native.send(portal, env), team.send(adopted, env)])
	expect(manages.map((r) => r.status)).toEqual([200, 200])
	for (const call of [...native.openPortal.mock.calls, ...team.openPortal.mock.calls])
		expect(call[0]).toMatchObject({ configuration: profile.id })
})

it('never opens a portal session without a pinned configuration', async () => {
	const f = await adoptedFixture()
	f.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	f.openPortal.mockResolvedValueOnce(session).mockResolvedValueOnce(cancelSession('sub_adopted'))
	const statuses = await Promise.all([f.send(adopted), f.send({ ...adopted, flow: 'cancel' })])
	expect(statuses.map((r) => r.status)).toEqual([200, 200])
	expect(f.openPortal.mock.calls.map((call) => call[0].configuration).toSorted((a, b) => a.localeCompare(b))).toEqual([
		cancelProfile.id,
		profile.id,
	])
	const unpinned = await Promise.all(
		['SUBSCRIPTION_STRIPE_PORTAL_CONFIGURATION', 'SUBSCRIPTION_STRIPE_CANCEL_PORTAL_CONFIGURATION'].map(
			async (name) => {
				const each = await adoptedFixture()
				each.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
				const env = { ...live, [name]: undefined }
				const flow = name.includes('CANCEL') ? { flow: 'cancel' } : {}
				const status = (await each.send({ ...adopted, ...flow }, env)).status
				expect(each.openPortal).not.toHaveBeenCalled()
				return status
			}
		)
	)
	expect(unpinned).toEqual([503, 503])
})

// Each refusal on its own: the rest of the customer is a valid adoption.
it.each([
	['a CourseBuilder-sold membership', { metadata: { ...adoptedCustomer.metadata, egghead_checkout: 'membership-v1' } }],
	['the erasure sentinel', { email: ERASURE_SENTINEL_EMAIL }],
	['an owner mirror that disagrees with the timeline', { metadata: { ...adoptedCustomer.metadata, egghead_owner: 'rails' } }],
	[
		'a flip back to Rails scheduled before a final CourseBuilder entry',
		{
			metadata: cbSince([
				{ owner: 'rails', since: 0 },
				{ owner: 'cb', since: 1_700_000_000 },
				{ owner: 'rails', since: 4_000_000_000 },
				{ owner: 'cb', since: 4_100_000_000 },
			]),
		},
	],
])('refuses an adopted portal for %s', async (_, patch) => {
	const f = await adoptedFixture()
	f.readCustomer.mockResolvedValue({ ...adoptedCustomer, ...patch })
	expect((await f.send(adopted)).status).toBe(503)
	expect(f.readPlan).not.toHaveBeenCalled()
	expect(f.openPortal).not.toHaveBeenCalled()
})

// A session opens only on a profile checked for the same flow: the Manage
// profile can never carry a cancel, nor the cancel profile a plain session.
it('opens a session only on a profile pinned for the same flow', async () => {
	const f = fixture()
	const stripe: Client = await f.provider()
	const destination = membershipDestination('https://egghead-web.vercel.app')
	if (!destination) throw new Error('destination')
	const read = (pinned: string) => stripe.billingPortal.configurations.retrieve(pinned)
	const manage = checkProfile(await read(profile.id), profile.id, destination)
	const cancel = checkProfile(await read(cancelProfile.id), cancelProfile.id, destination, 'cancel')
	const input = { customerId, subscriptionId: portal.subscriptionId }
	const results = await Promise.allSettled([
		openPortalSession(stripe, { ...input, flow: 'cancel' }, manage, destination, 'key-a'),
		openPortalSession(stripe, input, cancel, destination, 'key-b'),
	])
	expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
	expect(f.openPortal).not.toHaveBeenCalled()
})

// A feature Stripe adds to the portal later must read back off on both
// profiles; on, or not shaped as { enabled: false }, refuses the session.
it.each([
	['on', { enabled: true }, 503],
	['malformed', true, 503],
	['without an enabled flag', {}, 503],
	['off', { enabled: false }, 200],
])('treats an unknown portal feature that is %s by its state', async (_, feature, status) => {
	const [native, team] = await Promise.all([Promise.resolve(fixture()), adoptedFixture()])
	const extra = (row: typeof profile | typeof cancelProfile) => ({
		...row,
		features: { ...row.features, subscription_pause: feature },
	})
	native.getProfile.mockImplementation(async (asked: string): Promise<object> =>
		asked === cancelProfile.id ? extra(cancelProfile) : extra(profile)
	)
	team.getProfile.mockImplementation(async (asked: string): Promise<object> =>
		asked === cancelProfile.id ? extra(cancelProfile) : extra(profile)
	)
	native.plans.mockResolvedValue({ has_more: false, data: [{ ...native.plan, status: 'past_due' }] })
	native.openPortal.mockResolvedValue(session)
	team.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	team.openPortal.mockResolvedValue(cancelSession('sub_adopted'))
	const results = await Promise.all([native.send(portal), team.send({ ...adopted, flow: 'cancel' })])
	expect(results.map((r) => r.status)).toEqual([status, status])
})

// The live Manage and cancel profiles (Lockjaw's read) carry two features
// outside the known five, both off; Stripe always returns subscription_pause
// with a duration. Both portals must still open. This fails if the readback is
// tightened to a strict or deep-equal shape, which would be an outage.
const liveExtras = {
	browser_binding: { enabled: false },
	subscription_pause: { enabled: false, duration: { interval: 'month', interval_count: 1 } },
}
it('opens Manage and Cancel on profiles with the live extra features off', async () => {
	const [native, team] = await Promise.all([Promise.resolve(fixture()), adoptedFixture()])
	const withLiveExtras = (asked: string): object => {
		const row = asked === cancelProfile.id ? cancelProfile : profile
		return { ...row, features: { ...row.features, ...liveExtras } }
	}
	native.getProfile.mockImplementation(async (asked: string) => withLiveExtras(asked))
	team.getProfile.mockImplementation(async (asked: string) => withLiveExtras(asked))
	native.plans.mockResolvedValue({ has_more: false, data: [{ ...native.plan, status: 'past_due' }] })
	team.readPlan.mockResolvedValue({ ...teamPlan, status: 'past_due' })
	native.openPortal
		.mockResolvedValueOnce(session)
		.mockResolvedValueOnce(cancelSession(portal.subscriptionId))
	team.openPortal.mockResolvedValueOnce(session).mockResolvedValueOnce(cancelSession('sub_adopted'))
	const nativeResults = [await native.send(portal), await native.send({ ...portal, flow: 'cancel' })]
	const teamResults = [await team.send(adopted), await team.send({ ...adopted, flow: 'cancel' })]
	expect([...nativeResults, ...teamResults].map((r) => r.status)).toEqual([200, 200, 200, 200])
})
